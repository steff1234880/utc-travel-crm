/**
 * Facebook / Instagram Lead Ads subscription tests.
 *
 * All Meta Graph API calls are mocked through globalThis.fetch. No real Meta request is made and no
 * production data is touched. Run with a database URL that cannot be reached, e.g.:
 *   DATABASE_URL="postgresql://test:test@127.0.0.1:1/none" npx tsx tests/metaLeadgenSubscription.test.ts
 */
import assert from 'assert';

if (!process.env.DATABASE_URL || /neon\.tech|render\.com|amazonaws/i.test(process.env.DATABASE_URL)) {
  console.error('Refusing to run: set DATABASE_URL to an unreachable local URL (tests must never touch a real database).');
  process.exit(1);
}

import {
  subscribePageToLeadgen,
  inspectPageTokenExpiry,
  buildFacebookLeadgenAccountUpdate,
  readLeadgenSubscriptionState,
  buildInstagramAccountFromPages,
  redactSecrets,
  LEADGEN_SUBSCRIBED_FIELDS,
} from '../src/services/metaPageSubscriptionService';
import { generateOAuthState, consumeOAuthState, validateOAuthState } from '../src/utils/metaOAuthState';

const PAGE_ID = '643106459182358';
const APP_ID = '111222333444555';
const APP_SECRET = 'test_app_secret_value_0123456789';
const PAGE_TOKEN = 'EAAPAGETOKENtestvalue0123456789abcdef';

// ---------------------------------------------------------------- fetch mock
type MockCall = { url: string; method: string; headers: Record<string, string> };
type MockResponder = (call: MockCall) => { status: number; body: any };

const calls: MockCall[] = [];
let responder: MockResponder = () => ({ status: 500, body: { error: { message: 'no mock configured' } } });
const realFetch = globalThis.fetch;

(globalThis as any).fetch = async (url: any, init: any = {}) => {
  const call: MockCall = { url: String(url), method: init.method || 'GET', headers: init.headers || {} };
  calls.push(call);
  const { status, body } = responder(call);
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as any;
};

// Capture console output so we can assert tokens are never logged
const logged: string[] = [];
const origLog = console.log, origWarn = console.warn, origError = console.error;
const capture = (orig: (...a: any[]) => void) => (...args: any[]) => {
  logged.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  orig(...args);
};
console.log = capture(origLog);
console.warn = capture(origWarn);
console.error = capture(origError);

function reset(r: MockResponder) {
  calls.length = 0;
  responder = r;
}

const isSubscribePost = (c: MockCall) => c.method === 'POST' && c.url.includes(`/${PAGE_ID}/subscribed_apps`);
const isSubscribeGet = (c: MockCall) => c.method === 'GET' && c.url.includes(`/${PAGE_ID}/subscribed_apps`);

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed++;
  origLog(`✔ ${name}`);
}

async function run() {
  origLog('Running Meta Lead Ads subscription tests (mocked Graph API)...');

  await test('subscribes with leadgen only and verifies via GET subscribed_apps', async () => {
    reset((c) => {
      if (isSubscribePost(c)) return { status: 200, body: { success: true } };
      if (isSubscribeGet(c)) return { status: 200, body: { data: [{ id: APP_ID, name: 'UTC CRM', subscribed_fields: ['leadgen'] }] } };
      return { status: 404, body: {} };
    });
    const result = await subscribePageToLeadgen({ pageId: PAGE_ID, pageAccessToken: PAGE_TOKEN, appId: APP_ID });
    assert.strictEqual(result.status, 'SUBSCRIBED');
    assert.deepStrictEqual(result.subscribedFields, ['leadgen']);
    assert.strictEqual(result.error, null);

    assert.deepStrictEqual([...LEADGEN_SUBSCRIBED_FIELDS], ['leadgen']);
    const post = calls.find(isSubscribePost)!;
    assert.ok(post, 'POST subscribed_apps must be called');
    const postUrl = new URL(post.url);
    assert.strictEqual(postUrl.searchParams.get('subscribed_fields'), 'leadgen', 'must subscribe to leadgen only');
    assert.ok(!post.url.includes('messages'), 'must not request the messages field');
    assert.ok(calls.some(isSubscribeGet), 'GET subscribed_apps verification must be called');
    for (const c of calls) {
      assert.ok(!c.url.includes(PAGE_TOKEN), 'Page token must not be placed in the request URL');
      assert.strictEqual(c.headers.Authorization, `Bearer ${PAGE_TOKEN}`);
    }
  });

  await test('reports ERROR with the real Graph error when the subscribe call fails', async () => {
    reset((c) => {
      if (isSubscribePost(c)) {
        return {
          status: 403,
          body: { error: { message: '(#200) The user must be an administrator of the page', code: 200 } },
        };
      }
      return { status: 404, body: {} };
    });
    const result = await subscribePageToLeadgen({ pageId: PAGE_ID, pageAccessToken: PAGE_TOKEN, appId: APP_ID });
    assert.strictEqual(result.status, 'ERROR');
    assert.ok(result.error!.includes('The user must be an administrator of the page'), result.error!);
    assert.ok(result.error!.includes('code 200'));
    assert.ok(!calls.some(isSubscribeGet), 'no verification after a failed subscribe');
  });

  await test('does not report success when Meta returns success:false', async () => {
    reset((c) => (isSubscribePost(c) ? { status: 200, body: { success: false } } : { status: 404, body: {} }));
    const result = await subscribePageToLeadgen({ pageId: PAGE_ID, pageAccessToken: PAGE_TOKEN, appId: APP_ID });
    assert.strictEqual(result.status, 'ERROR');
    assert.ok(result.error!.includes('did not confirm'));
  });

  await test('does not report success when the read-back lacks leadgen', async () => {
    reset((c) => {
      if (isSubscribePost(c)) return { status: 200, body: { success: true } };
      if (isSubscribeGet(c)) return { status: 200, body: { data: [{ id: APP_ID, subscribed_fields: ['feed'] }] } };
      return { status: 404, body: {} };
    });
    const result = await subscribePageToLeadgen({ pageId: PAGE_ID, pageAccessToken: PAGE_TOKEN, appId: APP_ID });
    assert.strictEqual(result.status, 'ERROR');
    assert.ok(result.error!.includes('does not include leadgen'));
    assert.deepStrictEqual(result.subscribedFields, ['feed']);
  });

  await test('does not report success when our app is missing from subscribed_apps', async () => {
    reset((c) => {
      if (isSubscribePost(c)) return { status: 200, body: { success: true } };
      if (isSubscribeGet(c)) return { status: 200, body: { data: [{ id: '999', subscribed_fields: ['leadgen'] }] } };
      return { status: 404, body: {} };
    });
    const result = await subscribePageToLeadgen({ pageId: PAGE_ID, pageAccessToken: PAGE_TOKEN, appId: APP_ID });
    assert.strictEqual(result.status, 'ERROR');
    assert.ok(result.error!.includes(`app ${APP_ID} is not listed`));
  });

  await test('retry: a failed subscription can be retried and moves the account from ERROR to CONNECTED', async () => {
    const existingMetadata = { page_id: PAGE_ID, page_name: 'Universal Travel Company', onboarding_method: 'OAUTH_DIALOG' };
    const neverExpires = { expiresAt: null, source: 'DEBUG_TOKEN_NEVER_EXPIRES' as const, isValid: true, dataAccessExpiresAt: null, error: null };

    // Attempt 1 fails
    reset((c) => (isSubscribePost(c) ? { status: 400, body: { error: { message: 'Temporary Meta error', code: 2 } } } : { status: 404, body: {} }));
    const first = await subscribePageToLeadgen({ pageId: PAGE_ID, pageAccessToken: PAGE_TOKEN, appId: APP_ID });
    const failedUpdate = buildFacebookLeadgenAccountUpdate(existingMetadata, first, neverExpires);
    assert.strictEqual(failedUpdate.status, 'ERROR');
    assert.ok(failedUpdate.errorMessage!.startsWith('Lead Ads (leadgen) subscription failed: '));
    assert.strictEqual(failedUpdate.metadata.leadgen_subscription.status, 'ERROR');
    assert.strictEqual(readLeadgenSubscriptionState({ metadata: failedUpdate.metadata }).status, 'ERROR');

    // Retry (attempt 2) succeeds — same idempotent call, no OAuth involved
    reset((c) => {
      if (isSubscribePost(c)) return { status: 200, body: { success: true } };
      if (isSubscribeGet(c)) return { status: 200, body: { data: [{ id: APP_ID, subscribed_fields: ['leadgen'] }] } };
      return { status: 404, body: {} };
    });
    const second = await subscribePageToLeadgen({ pageId: PAGE_ID, pageAccessToken: PAGE_TOKEN, appId: APP_ID });
    const okUpdate = buildFacebookLeadgenAccountUpdate(failedUpdate.metadata, second, neverExpires);
    assert.strictEqual(okUpdate.status, 'CONNECTED');
    assert.strictEqual(okUpdate.errorMessage, null);
    assert.strictEqual(okUpdate.metadata.leadgen_subscription.status, 'SUBSCRIBED');
    assert.strictEqual(okUpdate.metadata.leadgen_subscription.error, null);
    assert.strictEqual(okUpdate.metadata.page_name, 'Universal Travel Company', 'existing metadata must be preserved');
    assert.strictEqual(readLeadgenSubscriptionState({ metadata: okUpdate.metadata }).status, 'SUBSCRIBED');
    assert.ok(!JSON.stringify(okUpdate).includes(PAGE_TOKEN), 'account update must never contain the token');
  });

  await test('legacy connected Pages without a recorded check report UNVERIFIED', async () => {
    assert.strictEqual(readLeadgenSubscriptionState({ metadata: { page_id: PAGE_ID } }).status, 'UNVERIFIED');
    assert.strictEqual(readLeadgenSubscriptionState(null).status, 'UNVERIFIED');
  });

  await test('Page token expiry: debug_token expires_at=0 is stored as never-expiring (null)', async () => {
    reset((c) =>
      c.url.includes('/debug_token')
        ? { status: 200, body: { data: { is_valid: true, expires_at: 0, data_access_expires_at: 1800000000 } } }
        : { status: 404, body: {} }
    );
    const info = await inspectPageTokenExpiry({ pageAccessToken: PAGE_TOKEN, appId: APP_ID, appSecret: APP_SECRET });
    assert.strictEqual(info.expiresAt, null);
    assert.strictEqual(info.source, 'DEBUG_TOKEN_NEVER_EXPIRES');
    assert.strictEqual(info.isValid, true);
    const call = calls[0];
    assert.strictEqual(call.headers.Authorization, `Bearer ${APP_ID}|${APP_SECRET}`);
    assert.strictEqual(new URL(call.url).searchParams.get('input_token'), PAGE_TOKEN);

    const update = buildFacebookLeadgenAccountUpdate({}, { status: 'SUBSCRIBED', subscribedFields: ['leadgen'], checkedAt: new Date().toISOString(), error: null }, info);
    assert.strictEqual(update.tokenExpiresAt, null, 'never-expiring Page token must not get a 60-day expiry');
  });

  await test('Page token expiry: a real expires_at is kept; failures fall back to unknown (null)', async () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    reset(() => ({ status: 200, body: { data: { is_valid: true, expires_at: future } } }));
    const dated = await inspectPageTokenExpiry({ pageAccessToken: PAGE_TOKEN, appId: APP_ID, appSecret: APP_SECRET });
    assert.strictEqual(dated.source, 'DEBUG_TOKEN');
    assert.strictEqual(dated.expiresAt!.getTime(), future * 1000);

    reset(() => ({ status: 400, body: { error: { message: `Invalid token access_token=${PAGE_TOKEN}` } } }));
    const failed = await inspectPageTokenExpiry({ pageAccessToken: PAGE_TOKEN, appId: APP_ID, appSecret: APP_SECRET });
    assert.strictEqual(failed.source, 'UNKNOWN');
    assert.strictEqual(failed.expiresAt, null);
    assert.ok(!failed.error!.includes(PAGE_TOKEN), 'token must be redacted from the error');

    reset(() => ({ status: 200, body: {} }));
    const noCreds = await inspectPageTokenExpiry({ pageAccessToken: PAGE_TOKEN, appId: null, appSecret: null });
    assert.strictEqual(noCreds.source, 'UNKNOWN');
    assert.strictEqual(calls.length, 0, 'no Graph call without app credentials');
  });

  await test('secrets are redacted from error text', async () => {
    const msg = redactSecrets(`failed access_token=${PAGE_TOKEN}&x=1 token ${PAGE_TOKEN} app ${APP_ID}|${APP_SECRET}`, [PAGE_TOKEN, APP_SECRET]);
    assert.ok(!msg.includes(PAGE_TOKEN));
    assert.ok(!msg.includes(APP_SECRET));
    assert.ok(msg.includes('[redacted]'));

    reset(() => ({ status: 400, body: { error: { message: `Bad token ${PAGE_TOKEN}` } } }));
    const result = await subscribePageToLeadgen({ pageId: PAGE_ID, pageAccessToken: PAGE_TOKEN, appId: APP_ID });
    assert.ok(!result.error!.includes(PAGE_TOKEN));
  });

  await test('Instagram OAuth: the originating platform is preserved through the OAuth state', async () => {
    const igState = generateOAuthState('https://utc-travel-crm-1.onrender.com/admin/settings?tab=meta', 'INSTAGRAM');
    const fbState = generateOAuthState('https://utc-travel-crm-1.onrender.com/admin/settings?tab=meta', 'FACEBOOK');
    const legacyState = generateOAuthState('https://example.test/cb');

    assert.strictEqual(consumeOAuthState(igState)?.platform, 'INSTAGRAM');
    assert.strictEqual(consumeOAuthState(igState), null, 'state is one-time use');
    assert.strictEqual(consumeOAuthState(fbState)?.platform, 'FACEBOOK');
    assert.strictEqual(consumeOAuthState(legacyState)?.platform, 'FACEBOOK', 'default platform stays FACEBOOK');
    assert.strictEqual(consumeOAuthState('state_forged_123'), null);

    const compat = generateOAuthState('https://example.test/cb');
    assert.strictEqual(validateOAuthState(compat), true);
    assert.strictEqual(validateOAuthState(compat), false);
  });

  await test('Instagram OAuth: callback rejects an Instagram flow posted as FACEBOOK (before any DB access)', async () => {
    const { handleOAuthCallbackController } = await import('../src/controllers/metaController');
    const state = generateOAuthState('https://utc-travel-crm-1.onrender.com/admin/settings?tab=meta', 'INSTAGRAM');
    let statusCode = 0;
    let body: any = null;
    const res: any = {
      status(code: number) { statusCode = code; return this; },
      json(payload: any) { body = payload; return this; },
    };
    reset(() => ({ status: 500, body: {} }));
    await handleOAuthCallbackController({ body: { code: 'abc', state, platform: 'FACEBOOK' } } as any, res);
    assert.strictEqual(statusCode, 400);
    assert.strictEqual(body.success, false);
    assert.ok(body.message.includes('started for INSTAGRAM'), body.message);
    assert.strictEqual(calls.length, 0, 'no Meta call may be made for a mismatched platform');
  });

  await test('Instagram account record is always INSTAGRAM and never overwrites the FACEBOOK Page', async () => {
    const pages = [
      { id: 'PAGE_WITHOUT_IG', name: 'Other Page' },
      { id: PAGE_ID, name: 'Universal Travel Company', instagram_business_account: { id: '17841400000000001', username: 'utctravel' } },
    ];
    const ig = buildInstagramAccountFromPages(pages)!;
    assert.strictEqual(ig.platform, 'INSTAGRAM');
    assert.strictEqual(ig.accountId, '17841400000000001');
    assert.notStrictEqual(ig.accountId, PAGE_ID, 'must not reuse the Facebook Page record key');
    assert.strictEqual(ig.accountName, '@utctravel');
    assert.strictEqual(ig.metadata.linked_page_id, PAGE_ID);
    assert.strictEqual(buildInstagramAccountFromPages([{ id: 'x', name: 'No IG' }]), null);
  });

  await test('no access token or app secret appears in any console output', async () => {
    const all = logged.join('\n');
    assert.ok(!all.includes(PAGE_TOKEN), 'Page token was logged');
    assert.ok(!all.includes(APP_SECRET), 'App secret was logged');
  });

  globalThis.fetch = realFetch;
  origLog(`\nAll ${passed} Meta Lead Ads subscription tests passed.`);
  process.exit(0);
}

run().catch((err) => {
  console.error = origError;
  origError('❌ Test failed:', err);
  process.exit(1);
});
