/**
 * One-time OAuth `state` store for the Meta OAuth dialog (CSRF protection).
 *
 * The state also records which platform the flow was started for, so the callback can no longer be told
 * "FACEBOOK" for an Instagram flow (which previously overwrote the Facebook Page record and token).
 * Kept free of Prisma imports so it can be unit tested in isolation.
 */

export type MetaOAuthPlatform = 'FACEBOOK' | 'INSTAGRAM' | 'WHATSAPP';

const STATE_TTL_MS = 10 * 60 * 1000;

interface OAuthStateEntry {
  createdAt: number;
  redirectUri: string;
  platform: MetaOAuthPlatform;
}

const oauthStateStore = new Map<string, OAuthStateEntry>();

export function normalizeMetaOAuthPlatform(value: unknown): MetaOAuthPlatform | null {
  const p = String(value ?? '').trim().toUpperCase();
  return p === 'FACEBOOK' || p === 'INSTAGRAM' || p === 'WHATSAPP' ? p : null;
}

function pruneExpired(now: number): void {
  for (const [key, entry] of oauthStateStore) {
    if (now - entry.createdAt > STATE_TTL_MS) oauthStateStore.delete(key);
  }
}

export function generateOAuthState(redirectUri: string, platform: unknown = 'FACEBOOK'): string {
  const now = Date.now();
  pruneExpired(now);
  const state = 'state_' + now + '_' + Math.random().toString(36).substring(2, 10);
  oauthStateStore.set(state, {
    createdAt: now,
    redirectUri,
    platform: normalizeMetaOAuthPlatform(platform) || 'FACEBOOK',
  });
  return state;
}

/**
 * Validate and consume (one-time use) an OAuth state. Returns the platform and redirect URI the flow was
 * started with, or null when the state is unknown, already used, or older than 10 minutes.
 */
export function consumeOAuthState(state: unknown): { platform: MetaOAuthPlatform; redirectUri: string } | null {
  if (typeof state !== 'string' || !state || !oauthStateStore.has(state)) return null;
  const item = oauthStateStore.get(state)!;
  oauthStateStore.delete(state);
  if (Date.now() - item.createdAt > STATE_TTL_MS) return null;
  return { platform: item.platform, redirectUri: item.redirectUri };
}

/** Backwards-compatible boolean form (one-time use). */
export function validateOAuthState(state: string): boolean {
  return consumeOAuthState(state) !== null;
}
