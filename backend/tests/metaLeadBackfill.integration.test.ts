/**
 * Historical Facebook / Instagram Lead Ads backfill, on a disposable local PostgreSQL database.
 * Every Meta Graph API call is mocked through globalThis.fetch; no real Meta request is made.
 * All phone numbers below are made up.
 *
 *   DATABASE_URL="postgresql://test@127.0.0.1:55441/meta_test" npx prisma db push --skip-generate
 *   DATABASE_URL="postgresql://test@127.0.0.1:55441/meta_test" npx tsx tests/metaLeadBackfill.integration.test.ts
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
import { stopMetaLeadAdsRecovery, META_LEAD_RECOVERY_WINDOW_DAYS } from '../src/services/metaLeadAdsService';
import {
  runMetaLeadBackfill,
  normalizePhoneLast10,
  validateBackfillRange,
  BackfillValidationError,
  META_LEAD_RETENTION_DAYS,
} from '../src/services/metaLeadBackfillService';

const PAGE_ID = '900000000000002';
const PAGE_TOKEN = 'EAAPAGETOKENbackfilltest123456';
const DAY = 24 * 3600 * 1000;
const now = Date.now();
const iso = (msAgo: number) => new Date(now - msAgo).toISOString();

// Made-up target phones
const P_FB = '9000000001';
const P_IG = '9000000002';
const P_OTHER = '9000000003';
const P_EXISTING = '9000000004';

type FakeLead = { id: string; form: string; created: string; platform: 'fb' | 'ig'; phone: string; name: string };
const LEADS: FakeLead[] = [
  { id: 'BF_FB', form: 'FORM1', created: iso(5 * DAY), platform: 'fb', phone: `+91 ${P_FB.slice(0, 5)} ${P_FB.slice(5)}`, name: 'Asha Fb' },
  { id: 'BF_OTHER', form: 'FORM1', created: iso(4 * DAY), platform: 'fb', phone: `91-${P_OTHER}`, name: 'Other Person' },
  { id: 'BF_TOO_OLD', form: 'FORM1', created: iso(40 * DAY), platform: 'fb', phone: `+91${P_FB}`, name: 'Old Lead' },
  { id: 'BF_IG', form: 'FORM2', created: iso(3 * DAY), platform: 'ig', phone: `+91${P_IG}`, name: 'Ivan Ig' },
  { id: 'BF_EXISTING', form: 'FORM2', created: iso(2 * DAY), platform: 'fb', phone: P_EXISTING, name: 'Already Here' },
];

function leadFields(l: FakeLead) {
  return [
    { name: 'full_name', values: [l.name] },
    { name: 'email', values: [`${l.id.toLowerCase()}@example.com`] },
    { name: 'phone_number', values: [l.phone] },
  ];
}

// ---------------------------------------------------------------- fetch mock (Graph API only)
const graphCalls: string[] = [];
const realFetch = globalThis.fetch;
function json(status: number, body: any) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as any;
}
(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input);
  if (!url.startsWith('https://graph.facebook.com/')) return realFetch(input, init);
  graphCalls.push(url);
  const u = new URL(url);
  const parts = u.pathname.split('/').filter(Boolean); // [version, id, edge?]
  const [, id, edge] = parts;
  if (u.searchParams.get('access_token') !== PAGE_TOKEN) return json(400, { error: { message: 'Invalid OAuth access token' } });

  if (id === PAGE_ID && edge === 'leadgen_forms') {
    if (u.searchParams.get('after') === 'p2') {
      return json(200, { data: [{ id: 'FORM2', name: 'Instagram Holidays', status: 'ACTIVE', leads_count: 2 }] });
    }
    const next = new URL(url);
    next.searchParams.set('after', 'p2');
    return json(200, { data: [{ id: 'FORM1', name: 'Kerala Packages', status: 'ACTIVE', leads_count: 3 }], paging: { next: next.toString() } });
  }
  if (edge === 'leads') {
    // Deliberately ignore the time filter so the client-side range check is exercised.
    const data = LEADS.filter((l) => l.form === id).map((l) => ({
      id: l.id, created_time: l.created, form_id: l.form, platform: l.platform, ad_id: `AD_${l.id}`, adset_id: `ADSET_${l.id}`, field_data: leadFields(l),
    }));
    return json(200, { data });
  }
  if (!edge && (id === 'FORM1' || id === 'FORM2')) return json(200, { id, name: id === 'FORM1' ? 'Kerala Packages' : 'Instagram Holidays' });
  const lead = LEADS.find((l) => l.id === id);
  if (lead && !edge) {
    return json(200, {
      id: lead.id, created_time: lead.created, platform: lead.platform, form_id: lead.form,
      campaign_id: 'CAMP1', campaign_name: 'Winter Kerala', adset_id: `ADSET_${lead.id}`, adset_name: 'Kerala 25-45',
      ad_id: `AD_${lead.id}`, ad_name: 'Houseboat video', field_data: leadFields(lead),
    });
  }
  return json(404, { error: { message: `unmocked ${u.pathname}` } });
};

// Capture console output to assert the token is never logged
const logged: string[] = [];
for (const k of ['log', 'warn', 'error'] as const) {
  const orig = console[k];
  console[k] = (...args: any[]) => { logged.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); orig(...args); };
}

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

async function resetDb() {
  await prisma.$executeRawUnsafe(`
    TRUNCATE "MetaMessage","MetaProcessedEvent","MetaAccount","MetaConfig","LeadAssignmentHistory","SalesActivity",
      "EnquiryAssignment","SalesLead","SalesPipelineStage","Enquiry","Customer","Employee","User","Role","SystemSettings" CASCADE`);
}

const range = { since: new Date(now - 30 * DAY), until: new Date(now) };

async function main() {
  await resetDb();
  await prisma.salesPipelineStage.create({ data: { name: 'New', orderIndex: 0, isDefault: true } });
  const role = await prisma.role.create({ data: { name: 'Sales Executive' } });
  for (const [i, n] of ['Anu', 'Binu'].entries()) {
    const user = await prisma.user.create({ data: { email: `exec${i}@test.local`, passwordHash: 'x', roleId: role.id } });
    await prisma.employee.create({ data: { firstName: n, lastName: 'Exec', employeeId: `BF-${i}`, userId: user.id } });
  }
  await prisma.metaConfig.create({ data: { id: 'default', appId: 'APP', isLive: false, webhookStatus: 'ACTIVE' } });
  await prisma.metaAccount.create({
    data: { platform: 'FACEBOOK', accountId: PAGE_ID, accountName: 'Test Page', status: 'CONNECTED', accessToken: encryptToken(PAGE_TOKEN), tokenExpiresAt: null },
  });
  // A customer who already reached the CRM (e.g. by WhatsApp) the day before submitting the form
  const existing = await prisma.customer.create({ data: { firstName: 'Already', lastName: 'Here', email: 'already@example.com', phone: `+91${P_EXISTING}` } });
  await prisma.enquiry.create({
    data: { referenceNumber: 'ENQ-EXISTING-1', source: 'WhatsApp - Organic', status: 'NEW', customerId: existing.id, createdAt: new Date(now - 3 * DAY) },
  });

  const app = express();
  app.use(express.json());
  app.use('/api/meta', metaRoutes);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    await test('phone normalisation keeps the last 10 digits', async () => {
      assert.strictEqual(normalizePhoneLast10('+91 90000 00001'), '9000000001');
      assert.strictEqual(normalizePhoneLast10('91-9000000001'), '9000000001');
      assert.strictEqual(normalizePhoneLast10('09000000001'), '9000000001');
      assert.strictEqual(normalizePhoneLast10('12345'), '');
    });

    await test(`date range is validated (max ${META_LEAD_RETENTION_DAYS} days back, no future, since < until)`, async () => {
      assert.throws(() => validateBackfillRange(new Date(now - 91 * DAY), new Date(now), new Date(now)), BackfillValidationError);
      assert.throws(() => validateBackfillRange(new Date(now - DAY), new Date(now + DAY), new Date(now)), BackfillValidationError);
      assert.throws(() => validateBackfillRange(new Date(now), new Date(now - DAY), new Date(now)), BackfillValidationError);
      assert.throws(() => validateBackfillRange(new Date('nope'), new Date(now), new Date(now)), BackfillValidationError);
      assert.doesNotThrow(() => validateBackfillRange(new Date(now - 89 * DAY), new Date(now), new Date(now)));
    });

    await test('dry run (the default) reads Meta and reports, but writes nothing', async () => {
      const report = await runMetaLeadBackfill({ ...range, phones: [`+91 ${P_FB}`, P_IG, P_EXISTING] });
      assert.strictEqual(report.dryRun, true);
      assert.strictEqual(report.formsScanned, 2, 'both pages of lead forms are read');
      assert.strictEqual(report.leadsInRange, 4, 'the 40-day-old lead is outside the range');
      const byId = Object.fromEntries(report.results.map((r) => [r.leadgenId, r]));
      assert.strictEqual(byId.BF_FB.status, 'WOULD_IMPORT');
      assert.strictEqual(byId.BF_FB.platform, 'Facebook');
      assert.strictEqual(byId.BF_IG.status, 'WOULD_IMPORT');
      assert.strictEqual(byId.BF_IG.platform, 'Instagram');
      assert.strictEqual(byId.BF_EXISTING.status, 'SKIPPED_EXISTING_ENQUIRY');
      assert.ok(!byId.BF_OTHER, 'non-target leads are only counted');
      assert.strictEqual(report.summary.SKIPPED_NOT_TARGET, 1);
      assert.deepStrictEqual(report.targetPhones!.map((t) => [t.phoneLast4, t.foundAtMeta]), [['0001', true], ['0002', true], ['0004', true]]);
      assert.strictEqual(await prisma.metaMessage.count(), 0);
      assert.strictEqual(await prisma.enquiry.count(), 1);
      assert.strictEqual(await prisma.customer.count(), 1);
    });

    await test('import creates Facebook and Instagram enquiries through the existing queue, assigned by round robin', async () => {
      const report = await runMetaLeadBackfill({ ...range, phones: [P_FB, P_IG, P_EXISTING], dryRun: false });
      assert.strictEqual(report.summary.IMPORTED, 2);
      assert.strictEqual(report.summary.SKIPPED_EXISTING_ENQUIRY, 1);

      for (const [leadId, source, phone] of [['BF_FB', 'Facebook Lead Ad', P_FB], ['BF_IG', 'Instagram Lead Ad', P_IG]] as const) {
        const row = await prisma.metaMessage.findFirst({ where: { platform: 'META_LEADGEN', externalId: leadId } });
        assert.strictEqual(row?.status, 'DELIVERED', `${leadId} delivered`);
        assert.strictEqual((row!.rawPayload as any).backfill, true);
        const enquiry = await prisma.enquiry.findUnique({ where: { id: row!.enquiryId! }, include: { customer: true, assignments: true } });
        assert.strictEqual(enquiry!.source, source);
        assert.strictEqual(enquiry!.customer.phone, `+91${phone}`);
        const original = LEADS.find((l) => l.id === leadId)!.created;
        const msg = enquiry!.message || '';
        assert.ok(msg.includes(`Lead Created: ${original}`), 'original Meta submission time is kept');
        assert.match(msg, /Campaign: Winter Kerala/);
        assert.match(msg, /Ad Set: Kerala 25-45/);
        assert.match(msg, new RegExp(`Ad Set ID: ADSET_${leadId}`));
        assert.match(msg, new RegExp(`Ad ID: AD_${leadId}`));
        assert.match(msg, /Imported by historical backfill/);
        const lead = await prisma.salesLead.findFirst({ where: { enquiryId: enquiry!.id } });
        assert.ok(lead?.assignedToId, `${leadId} assigned`);
        assert.strictEqual(enquiry!.assignments.length, 1, 'exactly one EnquiryAssignment');
      }
      const assignees = await prisma.salesLead.findMany({ where: { source: { in: ['Facebook Lead Ad', 'Instagram Lead Ad'] } }, select: { assignedToId: true } });
      assert.strictEqual(new Set(assignees.map((a) => a.assignedToId)).size, 2, 'round robin spreads the two leads over both executives');
      assert.strictEqual(await prisma.metaMessage.count({ where: { externalId: 'BF_OTHER' } }), 0, 'non-target lead not imported');
      assert.strictEqual(await prisma.metaMessage.count({ where: { externalId: 'BF_TOO_OLD' } }), 0, 'out-of-range lead not imported');
    });

    await test('running the import again creates no duplicate customers, enquiries or sales leads', async () => {
      const counts = async () => [await prisma.customer.count(), await prisma.enquiry.count(), await prisma.salesLead.count(), await prisma.metaMessage.count()];
      const before = await counts();
      const report = await runMetaLeadBackfill({ ...range, phones: [P_FB, P_IG], dryRun: false });
      assert.strictEqual(report.summary.IMPORTED, 0);
      assert.ok(report.results.every((r) => r.status === 'ALREADY_PROCESSED'));
      assert.deepStrictEqual(await counts(), before);
    });

    await test('a lead already in the webhook queue is left to the queue', async () => {
      await prisma.metaMessage.create({
        data: {
          platform: 'META_LEADGEN', externalId: 'BF_OTHER', senderId: PAGE_ID, recipientId: 'FORM1', direction: 'INBOUND', type: 'LEADGEN',
          content: 'Meta Leadgen Event (BF_OTHER)', status: 'FAILED', errorCode: null, errorMessage: 'x', rawPayload: { leadgen_id: 'BF_OTHER' },
        },
      });
      const report = await runMetaLeadBackfill({ ...range, phones: [P_OTHER], dryRun: false });
      assert.strictEqual(report.results[0].status, 'ALREADY_QUEUED');
      assert.strictEqual(await prisma.metaMessage.count({ where: { externalId: 'BF_OTHER' } }), 1);
    });

    await test('includeExistingCustomers imports onto the existing customer without a duplicate customer', async () => {
      const customersBefore = await prisma.customer.count();
      const report = await runMetaLeadBackfill({ ...range, phones: [P_EXISTING], dryRun: false, includeExistingCustomers: true });
      assert.strictEqual(report.results[0].status, 'IMPORTED');
      assert.strictEqual(await prisma.customer.count(), customersBefore, 'existing customer reused');
      const c = await prisma.customer.findFirst({ where: { phone: `+91${P_EXISTING}` }, include: { enquiries: true } });
      assert.strictEqual(c!.enquiries.length, 2);
    });

    await test(`failed-event recovery window is unchanged (${META_LEAD_RECOVERY_WINDOW_DAYS} days)`, async () => {
      assert.strictEqual(META_LEAD_RECOVERY_WINDOW_DAYS, 14);
    });

    await test('the endpoint requires authentication', async () => {
      const res = await realFetch(`${base}/api/meta/leads/backfill`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ since: range.since, until: range.until }),
      });
      assert.strictEqual(res.status, 401);
    });

    await test('the Page token never appears in logs or reports', async () => {
      const report = await runMetaLeadBackfill({ ...range });
      assert.ok(!JSON.stringify(report).includes(PAGE_TOKEN));
      assert.ok(!logged.some((l) => l.includes(PAGE_TOKEN)), 'token not logged');
      assert.ok(graphCalls.length > 0);
    });

    console.log(`\n${passed} passed`);
  } finally {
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
