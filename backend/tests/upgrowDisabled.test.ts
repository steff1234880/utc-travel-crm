/**
 * Offline test: the UpGrow WhatsApp kill switch.
 * Every network call (fetch) and every metaMessage DB call is trapped, so a regression fails loudly
 * instead of touching UpGrow or the database. No real messages are sent.
 *
 * Run: npx tsx tests/upgrowDisabled.test.ts
 */
import assert from 'assert';

let netCalls = 0;
let dbCalls = 0;
(globalThis as any).fetch = async () => {
  netCalls++;
  throw new Error('network call attempted while UpGrow is disabled');
};
process.env.UPGROW_WHATSAPP_API_KEY = 'ugc_offline_test_key';
delete process.env.UPGROW_WHATSAPP_ENABLED;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const prisma = require('../src/utils/prisma').default;
prisma.metaMessage = new Proxy(
  {},
  {
    get: () => async () => {
      dbCalls++;
      throw new Error('metaMessage DB call attempted while UpGrow is disabled');
    },
  }
);

// eslint-disable-next-line @typescript-eslint/no-var-requires
const svc = require('../src/services/upgrowWhatsAppService');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const ctl = require('../src/controllers/upgrowWhatsAppController');

function mockRes() {
  const r: any = { code: 0, body: null, headersSent: false };
  r.status = (c: number) => { r.code = c; return r; };
  r.json = (b: any) => { r.body = b; r.headersSent = true; return r; };
  r.send = (b: any) => { r.body = b; r.headersSent = true; return r; };
  r.sendStatus = (c: number) => { r.code = c; r.headersSent = true; return r; };
  return r;
}

async function runTests() {
  console.log('Running UpGrow WhatsApp disabled-mode tests...');

  // Default is OFF; only an explicit "true" enables it.
  assert.strictEqual(svc.isUpgrowWhatsAppEnabled(), false, 'UpGrow must be OFF when the flag is unset');
  for (const v of ['false', '', '0', '1', 'yes', 'on', 'enabled']) {
    process.env.UPGROW_WHATSAPP_ENABLED = v;
    assert.strictEqual(svc.isUpgrowWhatsAppEnabled(), false, `"${v}" must not enable UpGrow`);
  }
  process.env.UPGROW_WHATSAPP_ENABLED = 'false';
  console.log('✔ Flag defaults to OFF and only "true" enables it');

  // Entry points 3 & 4: outbound send (also used by the Meta WhatsApp send handler).
  const send = await svc.sendUpgrowWhatsAppMessage({ to: '919000000000', text: 'test', enquiryId: 'e1', customerId: 'c1' });
  assert.strictEqual(send.success, false);
  assert.strictEqual(send.status, 'DISABLED');
  console.log('✔ Outbound send is blocked');

  // Entry point 1: inbound webhook is acknowledged but nothing is stored or processed.
  const wr = mockRes();
  await ctl.handleUpgrowWebhookController(
    { body: { from: '919000000000', text: 'hi', name: 'Test' }, headers: {}, query: {} },
    wr
  );
  assert.strictEqual(wr.code, 200);
  assert.deepStrictEqual(wr.body, { received: true, processed: false, status: 'UPGROW_DISABLED' });
  console.log('✔ Inbound webhook is ignored (no message saved, no lead created)');

  // Entry point 2: recovery/retry processing does nothing.
  assert.strictEqual(await ctl.processUpgrowWebhookRecord('any-id'), false);
  ctl.startUpgrowWebhookRecovery();
  ctl.stopUpgrowWebhookRecovery();
  console.log('✔ Recovery sweeper does not start and queued rows are not processed');

  // Status endpoints report the OFF state.
  const sr = mockRes();
  await ctl.getUpgrowStatusController({}, sr);
  assert.strictEqual(sr.body.data.enabled, false);
  const vr = mockRes();
  await ctl.verifyUpgrowWebhookController({ query: {} }, vr);
  assert.strictEqual(vr.body.status, 'UPGROW_DISABLED');
  assert.strictEqual(vr.body.enabled, false);
  console.log('✔ Status and webhook check report enabled: false');

  assert.strictEqual(netCalls, 0, 'No network calls may be made while disabled');
  assert.strictEqual(dbCalls, 0, 'No metaMessage DB calls may be made while disabled');
  console.log('✔ 0 network calls, 0 message DB calls');

  console.log('\nAll UpGrow disabled-mode tests passed.');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Test execution failed:', err);
    process.exit(1);
  });
