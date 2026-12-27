/**
 * Complete Facebook / Instagram Instant Form answers: received -> stored -> returned by GET /api/enquiries/:id.
 * Runs on a disposable local PostgreSQL database; the Graph API is mocked, no real Meta request is made.
 *
 *   DATABASE_URL="postgresql://test@127.0.0.1:55441/meta_test" npx prisma db push --skip-generate
 *   DATABASE_URL="postgresql://test@127.0.0.1:55441/meta_test" npx tsx tests/leadFormResponses.integration.test.ts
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
import enquiryRoutes from '../src/routes/enquiryRoutes';
import leadAdsConnectorRoutes from '../src/routes/leadAdsConnectorRoutes';
import { generateAccessToken } from '../src/utils/jwt.utils';
import { __setMetaLeadFetchTestHook, stopMetaLeadAdsRecovery } from '../src/services/metaLeadAdsService';

const PAGE_ID = '900000000000001';
const SECRET = 'test-connector-secret-0123456789abcdef0123456789';
process.env.LEAD_ADS_CONNECTOR_SECRET = SECRET;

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

async function waitForRow(externalId: string, status = 'DELIVERED') {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    const row = await prisma.metaMessage.findFirst({ where: { externalId, status } });
    if (row) return row;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${externalId} did not reach ${status}`);
}

async function resetDb() {
  await prisma.$executeRawUnsafe(`
    TRUNCATE "MetaMessage","MetaProcessedEvent","MetaAccount","MetaConfig","LeadAssignmentHistory","SalesActivity",
      "EnquiryAssignment","SalesLead","SalesPipelineStage","Enquiry","Customer","Employee","User","Role","SystemSettings" CASCADE`);
}

async function main() {
  await resetDb();
  await prisma.salesPipelineStage.create({ data: { name: 'New', orderIndex: 0, isDefault: true } });
  const mkUser = async (roleName: string, n: number) => {
    const role = await prisma.role.create({
      data: { name: roleName, permissions: { connectOrCreate: { where: { name: 'enquiries:view' }, create: { name: 'enquiries:view' } } } },
    });
    const user = await prisma.user.create({ data: { email: `u${n}@test.local`, passwordHash: 'x', roleId: role.id } });
    return { user, role, token: generateAccessToken({ userId: user.id, email: user.email, roleId: role.id } as any) };
  };
  const admin = await mkUser('Admin', 1);
  const exec = await mkUser('Sales Executive', 2);
  await prisma.employee.create({ data: { firstName: 'Sam', lastName: 'Exec', employeeId: 'T-1', userId: exec.user.id } });
  await prisma.metaConfig.create({ data: { id: 'default', appId: 'APP', isLive: false, webhookStatus: 'ACTIVE' } });

  const app = express();
  app.use(express.json({ verify: (req: any, _res, buf) => { req.rawBody = buf; } }));
  app.use('/api/meta', metaRoutes);
  app.use('/api/enquiries', enquiryRoutes);
  app.use('/api/integrations/lead-ads', leadAdsConnectorRoutes);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: any, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const postConnector = (body: any) => post('/api/integrations/lead-ads', body, { 'x-utc-lead-secret': SECRET });
  const postWebhook = (value: any) =>
    post('/api/meta/webhook', { object: 'page', entry: [{ id: PAGE_ID, time: Date.now(), changes: [{ field: 'leadgen', value }] }] });
  const getDetails = async (enquiryId: string, token = admin.token) => {
    const res = await fetch(`${base}/api/enquiries/${enquiryId}`, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, data: ((await res.json()) as any).data };
  };

  const longQuestion = `Tell us about your dream holiday ${'x'.repeat(300)}?`;
  const longAnswer = 'We would like '.repeat(300).trim(); // > 2000 characters

  try {
    await test('Facebook connector lead: every question and answer is stored and returned, in form order', async () => {
      const res = await postConnector({
        id: 'F1',
        platform: 'fb',
        form_name: 'Kerala Enquiry Form',
        campaign_name: 'Kerala Backwaters',
        field_data: [
          { name: 'full_name', values: ['Asha Traveller'] },
          { name: 'phone_number', values: ['+91 98765 43210'] },
          { name: 'how_many_adults?', values: ['4'] },
          { name: 'which_places_do_you_like?', values: ['Munnar', 'Alleppey', 'Kochi'] },
          { name: 'आपका बजट क्या है?', values: ['₹50,000'] },
          { name: 'need_a_visa?', value: false },
          { name: 'anything_else?', values: null },
          { name: 'referred_by', values: [] },
          { name: longQuestion, values: [longAnswer] },
        ],
      });
      assert.strictEqual(res.status, 202);
      const row = await waitForRow('connector:F1');
      const { status, data } = await getDetails(row.enquiryId!);
      assert.strictEqual(status, 200);
      assert.deepStrictEqual(data.formResponses, [
        { question: 'full_name', answers: ['Asha Traveller'] },
        { question: 'phone_number', answers: ['+91 98765 43210'] },
        { question: 'how_many_adults?', answers: ['4'] },
        { question: 'which_places_do_you_like?', answers: ['Munnar', 'Alleppey', 'Kochi'] },
        { question: 'आपका बजट क्या है?', answers: ['₹50,000'] },
        { question: 'need_a_visa?', answers: ['false'] },
        { question: 'anything_else?', answers: [] },
        { question: 'referred_by', answers: [] },
        { question: longQuestion, answers: [longAnswer] },
      ]);
      // Existing details are unchanged.
      assert.strictEqual(data.source, 'Facebook Lead Ad');
      assert.strictEqual(data.destination, 'Kerala Backwaters');
      assert.strictEqual(data.customer.firstName, 'Asha');
      assert.match(data.message, /Form: Kerala Enquiry Form/);
      assert.strictEqual(data.assignments.length, 1);
      assert.ok(Array.isArray(data.notes) && Array.isArray(data.followUps) && Array.isArray(data.messages));
    });

    await test('Instagram connector lead in flat "fields" shape keeps every answer', async () => {
      const fields = { full_name: 'Ravi Kumar', phone_number: '9876500011', 'honeymoon_or_family?': 'Honeymoon', hotel_category: null };
      assert.strictEqual((await postConnector({ leadgen_id: 'I1', platform: 'ig', fields })).status, 202);
      const { data } = await getDetails((await waitForRow('connector:I1')).enquiryId!);
      assert.strictEqual(data.source, 'Instagram Lead Ad');
      assert.deepStrictEqual(data.formResponses, [
        { question: 'full_name', answers: ['Ravi Kumar'] },
        { question: 'phone_number', answers: ['9876500011'] },
        { question: 'honeymoon_or_family?', answers: ['Honeymoon'] },
        { question: 'hotel_category', answers: [] },
      ]);
    });

    await test('a form with only blank answers is still rejected', async () => {
      assert.strictEqual((await postConnector({ id: 'E1', field_data: [{ name: 'q', values: [''] }] })).status, 400);
    });

    await test('webhook lead: answers fetched from the Graph API are stored; keys injected in the webhook are ignored', async () => {
      __setMetaLeadFetchTestHook(async (id) => ({
        id,
        platform: 'ig',
        field_data: [
          { name: 'full_name', values: ['Graph Person'] },
          { name: 'phone_number', values: ['+91 90000 11111'] },
          { name: 'room_type?', values: ['Deluxe'] },
        ],
      }));
      const injected = { field_data: [{ name: 'fake', values: ['fake'] }] };
      await postWebhook({ leadgen_id: 'W1', page_id: PAGE_ID, connector_details: injected, graph_details: injected });
      const { data } = await getDetails((await waitForRow('W1')).enquiryId!);
      assert.deepStrictEqual(data.formResponses.map((r: any) => r.question), ['full_name', 'phone_number', 'room_type?']);
      assert.deepStrictEqual(data.formResponses[2].answers, ['Deluxe']);
    });

    await test('older webhook lead without stored answers returns none, then uses the connector copy if one exists', async () => {
      const row = await waitForRow('W1');
      await prisma.metaMessage.update({ where: { id: row.id }, data: { rawPayload: { leadgen_id: 'W1', page_id: PAGE_ID } } });
      assert.deepStrictEqual((await getDetails(row.enquiryId!)).data.formResponses, []);

      await postConnector({ id: 'W1', platform: 'ig', field_data: [{ name: 'room_type?', values: ['Deluxe'] }] });
      await waitForRow('connector:W1', 'DUPLICATE');
      assert.deepStrictEqual((await getDetails(row.enquiryId!)).data.formResponses, [{ question: 'room_type?', answers: ['Deluxe'] }]);
    });

    await test('non-lead enquiries have no form responses, and access rules still apply', async () => {
      const customer = await prisma.customer.findFirst();
      const web = await prisma.enquiry.create({ data: { referenceNumber: 'WEB-1', source: 'WEBSITE', customerId: customer!.id, message: 'Hi' } });
      await prisma.metaMessage.create({
        data: {
          platform: 'WHATSAPP', senderId: '1', recipientId: '2', direction: 'INBOUND', content: 'Hi', enquiryId: web.id,
          rawPayload: { graph_details: { field_data: [{ name: 'x', values: ['y'] }] } },
        },
      });
      const { data } = await getDetails(web.id);
      assert.deepStrictEqual(data.formResponses, []);
      assert.strictEqual(data.messages.length, 1);
      assert.strictEqual((await getDetails(web.id, exec.token)).status, 403, 'unassigned executive is still refused');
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
