/**
 * Connector endpoint for Facebook / Instagram Instant Form leads on a disposable local PostgreSQL database:
 *   POST /api/integrations/lead-ads (shared secret) -> durable queue -> Customer / Enquiry / SalesLead + round robin.
 * Also checks that the Meta webhook path still fetches leads from the Graph API (connector data in a webhook
 * payload is ignored) and that a lead arriving through both paths is imported once. No real Meta request is made.
 *
 *   DATABASE_URL="postgresql://test@127.0.0.1:55441/meta_test" npx prisma db push --skip-generate
 *   DATABASE_URL="postgresql://test@127.0.0.1:55441/meta_test" npx tsx tests/leadAdsConnector.integration.test.ts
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
import leadAdsConnectorRoutes from '../src/routes/leadAdsConnectorRoutes';
import { encryptToken } from '../src/utils/metaCrypto';
import { __setMetaLeadFetchTestHook, stopMetaLeadAdsRecovery } from '../src/services/metaLeadAdsService';

const PAGE_ID = '900000000000001';
const SECRET = 'test-connector-secret-0123456789abcdef0123456789';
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

async function resetDb() {
  await prisma.$executeRawUnsafe(`
    TRUNCATE "MetaMessage","MetaProcessedEvent","MetaAccount","MetaConfig","LeadAssignmentHistory","SalesActivity",
      "EnquiryAssignment","SalesLead","SalesPipelineStage","Enquiry","Customer","Employee","User","Role","SystemSettings" CASCADE`);
}

const fbLead = (id: string) => ({
  id,
  created_time: '2026-12-15T08:00:00+0000',
  platform: 'fb',
  page_id: PAGE_ID,
  page_name: 'Test Page',
  form_id: 'FORM1',
  form_name: 'Kerala Enquiry Form',
  ad_name: 'Backwaters Ad',
  campaign_name: 'Kerala Backwaters',
  field_data: [
    { name: 'full_name', values: ['Asha Traveller'] },
    { name: 'phone_number', values: ['+91 98765 43210'] },
    { name: 'email', values: ['asha@example.com'] },
    { name: 'when_do_you_want_to_travel?', values: ['January'] },
  ],
});

async function main() {
  await resetDb();
  await prisma.salesPipelineStage.create({ data: { name: 'New', orderIndex: 0, isDefault: true } });
  const role = await prisma.role.create({ data: { name: 'Sales Executive' } });
  const user = await prisma.user.create({ data: { email: 'exec@test.local', passwordHash: 'x', roleId: role.id } });
  await prisma.employee.create({ data: { firstName: 'Sam', lastName: 'Exec', employeeId: 'T-1', userId: user.id } });
  await prisma.metaConfig.create({ data: { id: 'default', appId: 'APP', isLive: false, webhookStatus: 'ACTIVE' } });
  await prisma.metaAccount.create({
    data: { platform: 'FACEBOOK', accountId: PAGE_ID, accountName: 'Test Page', status: 'CONNECTED', accessToken: encryptToken('EAAPAGETOKENvalue123456'), tokenExpiresAt: null },
  });

  // Graph API fetches are recorded; the connector path must never call it.
  const fetched: string[] = [];
  __setMetaLeadFetchTestHook(async (leadgenId) => {
    fetched.push(leadgenId);
    return {
      id: leadgenId,
      platform: 'fb',
      campaign_name: 'From Graph',
      field_data: [
        { name: 'full_name', values: ['Graph Person'] },
        { name: 'phone_number', values: ['+91 90000 11111'] },
      ],
    };
  });

  const app = express();
  app.use(express.json({ verify: (req: any, _res, buf) => { req.rawBody = buf; } }));
  app.use('/api/meta', metaRoutes);
  app.use('/api/integrations/lead-ads', leadAdsConnectorRoutes);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const postConnector = (body: any, headers: Record<string, string> = { 'x-utc-lead-secret': SECRET }) =>
    fetch(`${base}/api/integrations/lead-ads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const postWebhook = (value: any) =>
    fetch(`${base}/api/meta/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ object: 'page', entry: [{ id: PAGE_ID, time: Date.now(), changes: [{ field: 'leadgen', value }] }] }),
    });

  try {
    await test('endpoint is disabled (503) when LEAD_ADS_CONNECTOR_SECRET is not set', async () => {
      delete process.env.LEAD_ADS_CONNECTOR_SECRET;
      const res = await postConnector(fbLead('C_OFF'));
      assert.strictEqual(res.status, 503);
      process.env.LEAD_ADS_CONNECTOR_SECRET = 'too-short';
      assert.strictEqual((await postConnector(fbLead('C_OFF'))).status, 503, 'secrets under 32 characters are refused');
      process.env.LEAD_ADS_CONNECTOR_SECRET = SECRET;
    });

    await test('missing or wrong secret is rejected with 401 and nothing is stored', async () => {
      assert.strictEqual((await postConnector(fbLead('C_BAD'), {})).status, 401);
      assert.strictEqual((await postConnector(fbLead('C_BAD'), { 'x-utc-lead-secret': SECRET + 'x' })).status, 401);
      assert.strictEqual((await postConnector(fbLead('C_BAD'), { authorization: 'Bearer wrong' })).status, 401);
      assert.strictEqual(await prisma.metaMessage.count(), 0);
      assert.strictEqual(await prisma.enquiry.count(), 0);
    });

    await test('invalid payloads are rejected with 400', async () => {
      const noId = { ...fbLead('x'), id: undefined };
      assert.strictEqual((await postConnector(noId)).status, 400, 'lead id required');
      assert.strictEqual((await postConnector({ id: 'C_EMPTY', field_data: [] })).status, 400, 'form answers required');
      assert.strictEqual(await prisma.metaMessage.count(), 0);
    });

    await test('Facebook lead (Graph API field_data shape) becomes an assigned CRM enquiry without a Graph call', async () => {
      const res = await postConnector(fbLead('C_FB1'));
      assert.strictEqual(res.status, 202);
      const body: any = await res.json();
      assert.strictEqual(body.status, 'queued');
      const row = await waitFor(() => prisma.metaMessage.findFirst({ where: { externalId: 'connector:C_FB1', status: 'DELIVERED' } }));
      assert.strictEqual(row.type, 'LEADGEN_CONNECTOR');
      const enquiry = await prisma.enquiry.findUnique({ where: { id: row.enquiryId! }, include: { customer: true, assignments: true } });
      assert.strictEqual(enquiry!.source, 'Facebook Lead Ad');
      assert.strictEqual(enquiry!.destination, 'Kerala Backwaters');
      assert.match(enquiry!.message || '', /Meta Lead ID: C_FB1/);
      assert.match(enquiry!.message || '', /Form: Kerala Enquiry Form/);
      assert.match(enquiry!.message || '', /Form Answers: when_do_you_want_to_travel\?: January/);
      assert.strictEqual(enquiry!.customer.phone, '+919876543210');
      assert.strictEqual(enquiry!.customer.email, 'asha@example.com');
      const lead = await prisma.salesLead.findFirst({ where: { enquiryId: enquiry!.id } });
      assert.ok(lead?.assignedToId, 'assigned by the existing round robin');
      assert.strictEqual(enquiry!.assignments.length, 1);
      assert.deepStrictEqual(fetched, [], 'connector leads are not fetched from the Graph API');
    });

    await test('Instagram lead in flat "fields" shape with Bearer auth is labelled Instagram Lead Ad', async () => {
      const res = await postConnector(
        {
          leadgen_id: 77001,
          platform: 'Instagram',
          created_time: 1765785600,
          form_name: 'IG Form',
          fields: { full_name: 'Ravi Kumar', phone_number: '9876500011', destination: 'Dubai' },
        },
        { authorization: `Bearer ${SECRET}` }
      );
      assert.strictEqual(res.status, 202);
      const row = await waitFor(() => prisma.metaMessage.findFirst({ where: { externalId: 'connector:77001', status: 'DELIVERED' } }));
      const enquiry = await prisma.enquiry.findUnique({ where: { id: row.enquiryId! }, include: { customer: true } });
      assert.strictEqual(enquiry!.source, 'Instagram Lead Ad');
      assert.strictEqual(enquiry!.destination, 'Dubai');
      assert.strictEqual(enquiry!.customer.phone, '+9876500011');
      assert.match(enquiry!.message || '', /Lead Created: 2025-12-15T08:00:00.000Z/);
    });

    await test('the same lead sent twice by the connector is imported once', async () => {
      const before = await prisma.enquiry.count();
      const res = await postConnector(fbLead('C_FB1'));
      assert.strictEqual(res.status, 202);
      assert.strictEqual(((await res.json()) as any).status, 'already_received');
      await sleep(400);
      assert.strictEqual(await prisma.enquiry.count(), before);
    });

    await test('a lead already imported by the connector is not duplicated when the Meta webhook delivers it later', async () => {
      const before = await prisma.enquiry.count();
      assert.strictEqual((await postWebhook({ leadgen_id: 'C_FB1', page_id: PAGE_ID, form_id: 'FORM1' })).status, 200);
      const row = await waitFor(() => prisma.metaMessage.findFirst({ where: { externalId: 'C_FB1', status: 'DUPLICATE' } }));
      assert.ok(row);
      assert.strictEqual(await prisma.enquiry.count(), before);
      assert.strictEqual(await prisma.metaProcessedEvent.count({ where: { eventId: 'leadgen:C_FB1' } }), 1);
    });

    await test('lead details injected into an unsigned Meta webhook are ignored (still fetched from the Graph API)', async () => {
      fetched.length = 0;
      await postWebhook({
        leadgen_id: 'W_INJECT',
        page_id: PAGE_ID,
        connector_details: { id: 'W_INJECT', field_data: [{ name: 'full_name', values: ['Injected Name'] }] },
      });
      const row = await waitFor(() => prisma.metaMessage.findFirst({ where: { externalId: 'W_INJECT', status: 'DELIVERED' } }));
      const enquiry = await prisma.enquiry.findUnique({ where: { id: row.enquiryId! }, include: { customer: true } });
      assert.deepStrictEqual(fetched, ['W_INJECT']);
      assert.strictEqual(enquiry!.customer.firstName, 'Graph');
      assert.strictEqual(enquiry!.destination, 'From Graph');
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
