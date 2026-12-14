/**
 * End-to-end Facebook Lead Ads flow on a disposable local PostgreSQL database:
 *   POST /api/meta/webhook (leadgen) -> durable queue -> lead retrieval -> Customer / Enquiry / SalesLead.
 * Also covers duplicate prevention, the expired-Page-token failure, re-queue after reconnect, and the
 * long-lived token exchange. Meta Graph API calls are mocked; no real Meta request is made.
 *
 *   DATABASE_URL="postgresql://test@127.0.0.1:55441/meta_test" npx prisma db push --skip-generate
 *   DATABASE_URL="postgresql://test@127.0.0.1:55441/meta_test" npx tsx tests/metaLeadAdsFlow.integration.test.ts
 *
 * Refuses to run unless DATABASE_URL points at 127.0.0.1 / localhost. It writes and deletes rows.
 */
import assert from 'assert';
import type { AddressInfo } from 'net';

const dbUrl = process.env.DATABASE_URL || '';
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(dbUrl)) {
  console.error('Refusing to run: DATABASE_URL must point at a disposable local database (127.0.0.1 / localhost).');
  process.exit(1);
}

import express from 'express';
import prisma from '../src/utils/prisma';
import metaRoutes from '../src/routes/metaRoutes';
import { encryptToken } from '../src/utils/metaCrypto';
import {
  __setMetaLeadFetchTestHook,
  processMetaLeadRecord,
  requeueFailedMetaLeadEvents,
  stopMetaLeadAdsRecovery,
  META_LEAD_RECOVERY_WINDOW_DAYS,
} from '../src/services/metaLeadAdsService';
import { exchangeForLongLivedUserToken } from '../src/services/metaPageSubscriptionService';

const PAGE_ID = '900000000000001';
let passed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  PASS ${name}`);
  } catch (err) {
    console.error(`  FAIL ${name}`);
    throw err;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v as T;
    await sleep(100);
  }
  throw new Error('waitFor timed out');
}

function leadDetails(leadgenId: string, phone: string, email: string) {
  return {
    id: leadgenId,
    created_time: new Date().toISOString(),
    platform: 'fb',
    campaign_name: 'Kerala Backwaters',
    form_id: 'FORM1',
    field_data: [
      { name: 'full_name', values: ['Test Traveller'] },
      { name: 'email', values: [email] },
      { name: 'phone_number', values: [phone] },
    ],
  };
}

async function resetDb() {
  await prisma.$executeRawUnsafe(`
    TRUNCATE "MetaMessage","MetaProcessedEvent","MetaAccount","MetaConfig","LeadAssignmentHistory","SalesActivity",
      "EnquiryAssignment","SalesLead","SalesPipelineStage","Enquiry","Customer","Employee","User","Role","SystemSettings" CASCADE`);
}

async function main() {
  await resetDb();

  // Seed: one eligible Sales Executive, a connected Facebook Page with a non-expiring token, test mode config
  await prisma.salesPipelineStage.create({ data: { name: 'New', orderIndex: 0, isDefault: true } });
  const role = await prisma.role.create({ data: { name: 'Sales Executive' } });
  const user = await prisma.user.create({ data: { email: 'exec@test.local', passwordHash: 'x', roleId: role.id } });
  await prisma.employee.create({ data: { firstName: 'Sam', lastName: 'Exec', employeeId: 'T-1', userId: user.id } });
  await prisma.metaConfig.create({ data: { id: 'default', appId: 'APP', isLive: false, webhookStatus: 'ACTIVE' } });
  await prisma.metaAccount.create({
    data: { platform: 'FACEBOOK', accountId: PAGE_ID, accountName: 'Test Page', status: 'CONNECTED', accessToken: encryptToken('EAAPAGETOKENvalue123456'), tokenExpiresAt: null },
  });

  const fetched: string[] = [];
  __setMetaLeadFetchTestHook(async (leadgenId) => {
    fetched.push(leadgenId);
    return leadDetails(leadgenId, '+91 98765 43210', `traveller.${leadgenId}@example.com`);
  });

  const app = express();
  app.use(express.json({ verify: (req: any, _res, buf) => { req.rawBody = buf; } }));
  app.use('/api/meta', metaRoutes);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const postLead = (leadgenId: string) =>
    fetch(`${base}/api/meta/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        object: 'page',
        entry: [{ id: PAGE_ID, time: Date.now(), changes: [{ field: 'leadgen', value: { leadgen_id: leadgenId, page_id: PAGE_ID, form_id: 'FORM1', created_time: Math.floor(Date.now() / 1000) } }] }],
      }),
    });

  try {
    await test('leadgen webhook is acknowledged and becomes a CRM enquiry', async () => {
      const res = await postLead('LEAD_A');
      assert.strictEqual(res.status, 200);
      const row = await waitFor(() => prisma.metaMessage.findFirst({ where: { externalId: 'LEAD_A', status: 'DELIVERED' } }));
      const enquiry = await prisma.enquiry.findUnique({ where: { id: row.enquiryId! }, include: { customer: true, assignments: true } });
      assert.ok(enquiry);
      assert.strictEqual(enquiry!.source, 'Facebook Lead Ad');
      assert.strictEqual(enquiry!.destination, 'Kerala Backwaters');
      assert.match(enquiry!.message || '', /Meta Lead ID: LEAD_A/);
      assert.strictEqual(enquiry!.customer.phone, '+919876543210');
      const lead = await prisma.salesLead.findFirst({ where: { enquiryId: enquiry!.id } });
      assert.ok(lead?.assignedToId, 'lead is assigned by the existing round robin');
      assert.strictEqual(enquiry!.assignments.length, 1, 'exactly one EnquiryAssignment per lead');
      assert.deepStrictEqual(fetched, ['LEAD_A']);
    });

    await test('the same leadgen delivered again creates no duplicate enquiry', async () => {
      const res = await postLead('LEAD_A');
      assert.strictEqual(res.status, 200);
      await sleep(500);
      assert.strictEqual(await prisma.enquiry.count(), 1);
      assert.strictEqual(await prisma.metaMessage.count({ where: { externalId: 'LEAD_A' } }), 1);
      assert.strictEqual(await prisma.metaProcessedEvent.count({ where: { eventId: 'leadgen:LEAD_A' } }), 1);
    });

    await test('an expired Page token makes the lead fail after retries (the production symptom)', async () => {
      __setMetaLeadFetchTestHook(null); // use the real retrieval path, which checks the stored token expiry first
      await prisma.metaAccount.update({
        where: { platform_accountId: { platform: 'FACEBOOK', accountId: PAGE_ID } },
        data: { tokenExpiresAt: new Date(Date.now() - 60_000) },
      });
      const res = await postLead('LEAD_B');
      assert.strictEqual(res.status, 200);
      const row = await waitFor(() => prisma.metaMessage.findFirst({ where: { externalId: 'LEAD_B', errorMessage: { not: null } } }));
      for (let i = 0; i < 5; i++) await processMetaLeadRecord(row.id);
      const failed = await prisma.metaMessage.findUnique({ where: { id: row.id } });
      assert.strictEqual(failed!.status, 'FAILED');
      assert.match(failed!.errorMessage || '', /expired/);
      assert.strictEqual(await prisma.enquiry.count(), 1, 'no enquiry for LEAD_B');
    });

    await test('after reconnecting with a working token, failed leads are re-queued and imported once', async () => {
      await prisma.metaAccount.update({
        where: { platform_accountId: { platform: 'FACEBOOK', accountId: PAGE_ID } },
        data: { tokenExpiresAt: null },
      });
      __setMetaLeadFetchTestHook(async (id) => leadDetails(id, '+91 91234 56789', `b.${id}@example.com`));
      const count = await requeueFailedMetaLeadEvents();
      assert.strictEqual(count, 1);
      await waitFor(() => prisma.metaMessage.findFirst({ where: { externalId: 'LEAD_B', status: 'DELIVERED' } }));
      assert.strictEqual(await prisma.enquiry.count(), 2);
      assert.strictEqual(await requeueFailedMetaLeadEvents(), 0, 'nothing left to re-queue');
      assert.strictEqual(await prisma.enquiry.count(), 2);
    });

    await test(`recovery window is ${META_LEAD_RECOVERY_WINDOW_DAYS} days: newer failures re-queued, older ones left alone`, async () => {
      const DAY = 24 * 3600 * 1000;
      const seedFailed = (leadgenId: string, ageMs: number) =>
        prisma.metaMessage.create({
          data: {
            platform: 'META_LEADGEN', externalId: leadgenId, senderId: PAGE_ID, recipientId: 'FORM1', direction: 'INBOUND',
            type: 'LEADGEN', content: `Meta Leadgen Event (${leadgenId})`, status: 'FAILED', errorCode: null,
            errorMessage: 'Facebook Page access token has expired; client re-authorization required',
            rawPayload: { leadgen_id: leadgenId, page_id: PAGE_ID, form_id: 'FORM1' },
            createdAt: new Date(Date.now() - ageMs),
          },
        });
      await seedFailed('LEAD_RECENT', 3 * DAY);
      await seedFailed('LEAD_EDGE_IN', 14 * DAY - 60 * 60 * 1000); // 13 days 23 hours old
      await seedFailed('LEAD_EDGE_OUT', 14 * DAY + 60 * 60 * 1000); // 14 days 1 hour old
      await seedFailed('LEAD_OLD', 30 * DAY);
      // A FAILED row whose lead was already imported earlier (e.g. by an older delivery) must not duplicate
      await seedFailed('LEAD_A_REPLAY', 2 * DAY);
      await prisma.metaProcessedEvent.create({ data: { eventId: 'leadgen:LEAD_A_REPLAY', eventType: 'LEADGEN' } });

      const enquiriesBefore = await prisma.enquiry.count();
      const count = await requeueFailedMetaLeadEvents();
      assert.strictEqual(count, 3, 'only the three failures inside the window are re-queued');

      await waitFor(async () => (await prisma.metaMessage.count({ where: { externalId: { in: ['LEAD_RECENT', 'LEAD_EDGE_IN'] }, status: 'DELIVERED' } })) === 2);
      await waitFor(() => prisma.metaMessage.findFirst({ where: { externalId: 'LEAD_A_REPLAY', status: 'DUPLICATE' } }));

      for (const id of ['LEAD_EDGE_OUT', 'LEAD_OLD']) {
        const row = await prisma.metaMessage.findFirst({ where: { externalId: id } });
        assert.strictEqual(row!.status, 'FAILED', `${id} stays FAILED`);
        assert.strictEqual(row!.errorCode, null, `${id} is not queued`);
        assert.strictEqual(row!.enquiryId, null);
      }
      assert.strictEqual(await prisma.enquiry.count(), enquiriesBefore + 2, 'exactly two new enquiries, no duplicate');
      assert.strictEqual(await prisma.metaProcessedEvent.count({ where: { eventId: 'leadgen:LEAD_A_REPLAY' } }), 1);

      // Running recovery again changes nothing and creates no duplicates
      assert.strictEqual(await requeueFailedMetaLeadEvents(), 0);
      await sleep(300);
      assert.strictEqual(await prisma.enquiry.count(), enquiriesBefore + 2);
    });

    await test('OAuth token is exchanged for a long-lived token (fb_exchange_token)', async () => {
      const realFetch = globalThis.fetch;
      let calledUrl = '';
      (globalThis as any).fetch = async (url: any) => {
        calledUrl = String(url);
        return { ok: true, status: 200, json: async () => ({ access_token: 'EAALONGLIVEDtoken123456', expires_in: 5183944 }) } as any;
      };
      try {
        const r = await exchangeForLongLivedUserToken({ shortLivedToken: 'EAASHORTtoken123456', appId: 'APP', appSecret: 'secret_value_123' });
        assert.strictEqual(r.accessToken, 'EAALONGLIVEDtoken123456');
        assert.strictEqual(r.expiresIn, 5183944);
        assert.match(calledUrl, /\/oauth\/access_token\?/);
        assert.match(calledUrl, /grant_type=fb_exchange_token/);

        (globalThis as any).fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: { message: 'Invalid client_secret secret_value_123', code: 1 } }) }) as any;
        await assert.rejects(
          exchangeForLongLivedUserToken({ shortLivedToken: 'EAASHORTtoken123456', appId: 'APP', appSecret: 'secret_value_123' }),
          (e: any) => /Long-lived token exchange failed/.test(e.message) && !e.message.includes('secret_value_123'),
        );
      } finally {
        (globalThis as any).fetch = realFetch;
      }
    });

    console.log(`\n${passed} passed`);
  } finally {
    __setMetaLeadFetchTestHook(null);
    stopMetaLeadAdsRecovery();
    server.close();
    await resetDb();
    await prisma.$disconnect();
  }
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});
