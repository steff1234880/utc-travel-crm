/**
 * Facebook Page → Lead Ads (leadgen) webhook subscription and Page token inspection.
 *
 * Deliberately free of Prisma imports so the logic can be unit tested with a mocked `fetch`.
 * Access tokens are sent in the Authorization header and are scrubbed from every error message
 * this module returns.
 *
 * Instagram Lead Ads are delivered through the linked Facebook Page's `leadgen` webhook, so this
 * single Page subscription covers both Facebook and Instagram lead forms.
 */

const GRAPH_VERSION = process.env.META_GRAPH_API_VERSION || 'v21.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;
const GRAPH_TIMEOUT_MS = 15000;

/** Only the leadgen field: `messages` requires pages_messaging, which the Lead Ads OAuth flow does not request. */
export const LEADGEN_SUBSCRIBED_FIELDS = ['leadgen'] as const;

export type LeadgenSubscriptionStatus = 'SUBSCRIBED' | 'ERROR';

export interface LeadgenSubscriptionResult {
  status: LeadgenSubscriptionStatus;
  subscribedFields: string[];
  checkedAt: string;
  error: string | null;
}

export interface PageTokenExpiryInfo {
  /** null = Meta reports the token never expires, or expiry could not be determined */
  expiresAt: Date | null;
  source: 'DEBUG_TOKEN_NEVER_EXPIRES' | 'DEBUG_TOKEN' | 'UNKNOWN';
  isValid: boolean | null;
  dataAccessExpiresAt: string | null;
  error: string | null;
}

/**
 * Remove anything that looks like an access token or app secret from a message.
 */
export function redactSecrets(message: string, secrets: Array<string | null | undefined> = []): string {
  let out = String(message || '');
  for (const s of secrets) {
    if (s && s.length >= 6) out = out.split(s).join('[redacted]');
  }
  out = out.replace(/(access_token|input_token|client_secret)=[^&\s"']+/gi, '$1=[redacted]');
  out = out.replace(/\bEAA[A-Za-z0-9]{10,}\b/g, '[redacted]');
  out = out.replace(/\b\d{6,}\|[A-Za-z0-9_-]{16,}\b/g, '[redacted]');
  return out.slice(0, 500);
}

/** Extract a human readable Graph API error message without leaking tokens. */
export function describeGraphError(err: any, secrets: Array<string | null | undefined> = []): string {
  const graphErr = err?.response?.data?.error;
  let msg: string;
  if (graphErr?.message) {
    const code = graphErr.code !== undefined ? ` (code ${graphErr.code}${graphErr.error_subcode ? `/${graphErr.error_subcode}` : ''})` : '';
    msg = `${graphErr.message}${code}`;
  } else {
    msg = err?.message || String(err || 'Unknown Meta Graph API error');
  }
  return redactSecrets(msg, secrets);
}

async function graphRequest(
  path: string,
  opts: { method?: 'GET' | 'POST'; bearer: string; query?: Record<string, string> }
): Promise<any> {
  const qs = opts.query ? `?${new URLSearchParams(opts.query).toString()}` : '';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GRAPH_TIMEOUT_MS);
  try {
    const res = await fetch(`${GRAPH_BASE}${path}${qs}`, {
      method: opts.method || 'GET',
      headers: { Authorization: `Bearer ${opts.bearer}` },
      signal: controller.signal,
    });
    let data: any = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      throw { response: { data, status: res.status } };
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Exchange the short-lived User token returned by the OAuth `code` exchange for a long-lived User token
 * (grant_type=fb_exchange_token). Page tokens read from /me/accounts with a SHORT-lived User token are
 * themselves short-lived (they expire within hours), after which every leadgen webhook fails at lead
 * retrieval. Page tokens read with a LONG-lived User token do not expire.
 */
export async function exchangeForLongLivedUserToken(params: {
  shortLivedToken: string;
  appId: string;
  appSecret: string;
}): Promise<{ accessToken: string; expiresIn: number | null }> {
  const { shortLivedToken, appId, appSecret } = params;
  const qs = new URLSearchParams({
    grant_type: 'fb_exchange_token',
    client_id: appId,
    client_secret: appSecret,
    fb_exchange_token: shortLivedToken,
  }).toString();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GRAPH_TIMEOUT_MS);
  try {
    const res = await fetch(`${GRAPH_BASE}/oauth/access_token?${qs}`, { method: 'GET', signal: controller.signal });
    let data: any = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok || !data?.access_token) {
      const err = { response: { data, status: res.status } };
      throw new Error(`Long-lived token exchange failed: ${describeGraphError(err, [shortLivedToken, appSecret])}`);
    }
    const expiresIn = Number(data.expires_in);
    return { accessToken: String(data.access_token), expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : null };
  } catch (err: any) {
    throw new Error(redactSecrets(err?.message || String(err), [shortLivedToken, appSecret]));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Subscribe a Page to the app's `leadgen` webhook and confirm it with GET /{page-id}/subscribed_apps.
 * Returns SUBSCRIBED only when Meta answered `success: true` AND the read-back lists `leadgen`.
 * Idempotent: safe to call again for an already-subscribed Page (used by the retry action).
 */
export async function subscribePageToLeadgen(params: {
  pageId: string;
  pageAccessToken: string;
  appId?: string | null;
}): Promise<LeadgenSubscriptionResult> {
  const { pageId, pageAccessToken, appId } = params;
  const checkedAt = new Date().toISOString();
  const secrets = [pageAccessToken];

  if (!pageId || !pageAccessToken) {
    return { status: 'ERROR', subscribedFields: [], checkedAt, error: 'Facebook Page ID or Page access token is missing' };
  }

  const pagePath = `/${encodeURIComponent(pageId)}/subscribed_apps`;

  // 1. Subscribe
  try {
    const subRes = await graphRequest(pagePath, {
      method: 'POST',
      bearer: pageAccessToken,
      query: { subscribed_fields: LEADGEN_SUBSCRIBED_FIELDS.join(',') },
    });
    if (subRes?.success !== true) {
      return {
        status: 'ERROR',
        subscribedFields: [],
        checkedAt,
        error: redactSecrets(`Meta did not confirm the leadgen subscription (response: ${JSON.stringify(subRes)})`, secrets),
      };
    }
  } catch (err) {
    return { status: 'ERROR', subscribedFields: [], checkedAt, error: `Subscribe request failed: ${describeGraphError(err, secrets)}` };
  }

  // 2. Verify by reading the subscription back
  try {
    const verifyRes = await graphRequest(pagePath, { method: 'GET', bearer: pageAccessToken });
    const apps: any[] = Array.isArray(verifyRes?.data) ? verifyRes.data : [];
    const ourApp = appId ? apps.find((a) => String(a?.id) === String(appId)) : apps[0];
    const fields: string[] = Array.isArray(ourApp?.subscribed_fields)
      ? ourApp.subscribed_fields.map((f: any) => String(typeof f === 'string' ? f : f?.name || ''))
      : [];

    if (!ourApp) {
      return {
        status: 'ERROR',
        subscribedFields: [],
        checkedAt,
        error: appId
          ? `Subscription not confirmed: app ${appId} is not listed in the Page's subscribed_apps`
          : "Subscription not confirmed: no app is listed in the Page's subscribed_apps",
      };
    }
    if (!fields.includes('leadgen')) {
      return {
        status: 'ERROR',
        subscribedFields: fields,
        checkedAt,
        error: `Subscription not confirmed: subscribed_fields does not include leadgen (found: ${fields.join(',') || 'none'})`,
      };
    }
    return { status: 'SUBSCRIBED', subscribedFields: fields, checkedAt, error: null };
  } catch (err) {
    return { status: 'ERROR', subscribedFields: [], checkedAt, error: `Subscription verification failed: ${describeGraphError(err, secrets)}` };
  }
}

/**
 * Inspect a Page access token with /debug_token (app access token auth).
 * Page tokens derived from a long-lived user token report expires_at = 0 (never expires); they must not
 * inherit the 60-day expiry of the user token they were obtained from.
 */
export async function inspectPageTokenExpiry(params: {
  pageAccessToken: string;
  appId?: string | null;
  appSecret?: string | null;
}): Promise<PageTokenExpiryInfo> {
  const { pageAccessToken, appId, appSecret } = params;
  const unknown = (error: string | null): PageTokenExpiryInfo => ({
    expiresAt: null,
    source: 'UNKNOWN',
    isValid: null,
    dataAccessExpiresAt: null,
    error,
  });

  if (!pageAccessToken) return unknown('Page access token is missing');
  if (!appId || !appSecret) return unknown('Meta App ID / App Secret not configured; Page token expiry could not be inspected');

  try {
    const res = await graphRequest('/debug_token', {
      method: 'GET',
      bearer: `${appId}|${appSecret}`,
      query: { input_token: pageAccessToken },
    });
    const d = res?.data || {};
    const expiresAtSec = Number(d.expires_at);
    const dataAccessSec = Number(d.data_access_expires_at);
    const dataAccessExpiresAt = Number.isFinite(dataAccessSec) && dataAccessSec > 0 ? new Date(dataAccessSec * 1000).toISOString() : null;
    const isValid = typeof d.is_valid === 'boolean' ? d.is_valid : null;

    if (d.expires_at !== undefined && d.expires_at !== null && expiresAtSec === 0) {
      return { expiresAt: null, source: 'DEBUG_TOKEN_NEVER_EXPIRES', isValid, dataAccessExpiresAt, error: null };
    }
    if (Number.isFinite(expiresAtSec) && expiresAtSec > 0) {
      return { expiresAt: new Date(expiresAtSec * 1000), source: 'DEBUG_TOKEN', isValid, dataAccessExpiresAt, error: null };
    }
    return { ...unknown('debug_token did not return expires_at'), isValid, dataAccessExpiresAt };
  } catch (err) {
    return unknown(`debug_token failed: ${describeGraphError(err, [pageAccessToken, appSecret, `${appId}|${appSecret}`])}`);
  }
}

/**
 * Build the MetaAccount update for a Facebook Page after a subscription attempt.
 * Never includes the access token.
 */
export function buildFacebookLeadgenAccountUpdate(
  existingMetadata: any,
  subscription: LeadgenSubscriptionResult,
  expiry: PageTokenExpiryInfo
): { status: 'CONNECTED' | 'ERROR'; errorMessage: string | null; tokenExpiresAt: Date | null; metadata: Record<string, any> } {
  const base = existingMetadata && typeof existingMetadata === 'object' && !Array.isArray(existingMetadata) ? existingMetadata : {};
  const subscribed = subscription.status === 'SUBSCRIBED';
  return {
    status: subscribed ? 'CONNECTED' : 'ERROR',
    errorMessage: subscribed ? null : `Lead Ads (leadgen) subscription failed: ${subscription.error || 'unknown error'}`,
    tokenExpiresAt: expiry.expiresAt,
    metadata: {
      ...base,
      leadgen_subscription: {
        status: subscription.status,
        subscribed_fields: subscription.subscribedFields,
        checked_at: subscription.checkedAt,
        error: subscription.error,
      },
      page_token_expiry: {
        source: expiry.source,
        expires_at: expiry.expiresAt ? expiry.expiresAt.toISOString() : null,
        is_valid: expiry.isValid,
        data_access_expires_at: expiry.dataAccessExpiresAt,
        error: expiry.error,
        checked_at: subscription.checkedAt,
      },
    },
  };
}

/**
 * Read the stored leadgen subscription state for the settings UI.
 * Pages connected before this check existed report UNVERIFIED.
 */
export function readLeadgenSubscriptionState(account: any): {
  status: 'SUBSCRIBED' | 'ERROR' | 'UNVERIFIED';
  error: string | null;
  checkedAt: string | null;
  subscribedFields: string[];
} {
  const sub = (account?.metadata as any)?.leadgen_subscription;
  if (!sub || (sub.status !== 'SUBSCRIBED' && sub.status !== 'ERROR')) {
    return { status: 'UNVERIFIED', error: null, checkedAt: null, subscribedFields: [] };
  }
  return {
    status: sub.status,
    error: sub.error || null,
    checkedAt: sub.checked_at || null,
    subscribedFields: Array.isArray(sub.subscribed_fields) ? sub.subscribed_fields : [],
  };
}

/**
 * From GET /me/accounts?fields=id,name,instagram_business_account{id,username}, pick the first Page with a
 * linked Instagram professional account and build an INSTAGRAM MetaAccount record.
 * The result is always platform INSTAGRAM so it can never overwrite the FACEBOOK Page record.
 */
export function buildInstagramAccountFromPages(pages: any[]): {
  platform: 'INSTAGRAM';
  accountId: string;
  accountName: string;
  metadata: Record<string, any>;
} | null {
  const page = (Array.isArray(pages) ? pages : []).find((p) => p?.instagram_business_account?.id);
  if (!page) return null;
  const ig = page.instagram_business_account;
  return {
    platform: 'INSTAGRAM',
    accountId: String(ig.id),
    accountName: ig.username ? `@${ig.username}` : `Instagram ${ig.id}`,
    metadata: {
      ig_user_id: String(ig.id),
      username: ig.username || null,
      linked_page_id: String(page.id),
      linked_page_name: page.name || null,
      lead_ads_delivery: 'Instagram Lead Ads arrive through the linked Facebook Page leadgen webhook',
      onboarding_method: 'OAUTH_DIALOG',
      connected_at: new Date().toISOString(),
    },
  };
}

/** Fetch the user's Pages with their linked Instagram professional accounts (no Page tokens requested). */
export async function fetchPagesWithInstagram(userAccessToken: string): Promise<any[]> {
  const res = await graphRequest('/me/accounts', {
    method: 'GET',
    bearer: userAccessToken,
    query: { fields: 'id,name,instagram_business_account{id,username}' },
  });
  return Array.isArray(res?.data) ? res.data : [];
}
