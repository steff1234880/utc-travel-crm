/**
 * Pure HRMS rules (no database access) so they can be unit tested in isolation.
 *
 * Documents and contracts are stored as Google Drive links only. The CRM never downloads,
 * uploads or proxies the files and never calls the Google Drive API.
 */

export const EMPLOYMENT_ID_PREFIX = 'UTC-EMP-';
export const EMPLOYMENT_ID_SEQUENCE_KEY = 'EMPLOYMENT_ID';
export const EMPLOYMENT_ID_PATTERN = /^UTC-EMP-(\d+)$/;

export const DOCUMENT_TYPES = [
  'ID_PROOF',
  'ADDRESS_PROOF',
  'PASSPORT',
  'VISA',
  'PHOTO',
  'RESUME',
  'EDUCATION_CERTIFICATE',
  'EXPERIENCE_LETTER',
  'RELIEVING_LETTER',
  'OFFER_LETTER',
  'BANK_DETAILS',
  'OTHER',
] as const;

export const DOCUMENT_VERIFICATION_STATUSES = ['PENDING', 'VERIFIED', 'REJECTED'] as const;

export const CONTRACT_TYPES = ['PERMANENT', 'FIXED_TERM', 'PROBATION', 'INTERNSHIP', 'CONSULTANT'] as const;
export const CONTRACT_STATUSES = ['ACTIVE', 'SUPERSEDED', 'TERMINATED'] as const;

export const ONBOARDING_STATUSES = ['IN_PROGRESS', 'ON_HOLD', 'COMPLETED'] as const;
export const EMPLOYMENT_TYPES = ['FULL_TIME', 'PART_TIME', 'CONTRACT', 'INTERN'] as const;
export const GENDERS = ['MALE', 'FEMALE', 'OTHER', 'PREFER_NOT_TO_SAY'] as const;

export const REMARKS_MIN_LENGTH = 3;
export const REMARKS_MAX_LENGTH = 1000;
export const DRIVE_URL_MAX_LENGTH = 2048;

/** UTC-EMP-0001 style identifier. Numbers above 9999 keep growing (UTC-EMP-10000). */
export function formatEmploymentId(sequence: number): string {
  if (!Number.isInteger(sequence) || sequence < 1) {
    throw new Error(`Invalid employment ID sequence: ${sequence}`);
  }
  return `${EMPLOYMENT_ID_PREFIX}${String(sequence).padStart(4, '0')}`;
}

/** Returns the numeric part of a UTC-EMP-#### id, or null when the id uses another format. */
export function parseEmploymentIdNumber(employmentId: string): number | null {
  const match = EMPLOYMENT_ID_PATTERN.exec((employmentId || '').trim());
  return match ? Number(match[1]) : null;
}

const DRIVE_HOSTS = new Set(['drive.google.com', 'docs.google.com']);
const DRIVE_ID = '([A-Za-z0-9_-]{10,})';
const DRIVE_PATH_PATTERNS: RegExp[] = [
  new RegExp(`^/file(?:/u/\\d+)?/d/${DRIVE_ID}`),
  new RegExp(`^/drive(?:/u/\\d+)?/folders/${DRIVE_ID}`),
  new RegExp(`^/(?:document|spreadsheets|presentation|forms|drawings)(?:/u/\\d+)?/d/(?:e/)?${DRIVE_ID}`),
];

export type DriveLinkResult =
  | { ok: true; url: string; fileId: string }
  | { ok: false; error: string };

/**
 * Accepts only https links to a specific Google Drive / Google Docs file or folder.
 * Rejects other hosts, look-alike hosts, embedded credentials and links without a file id.
 */
export function parseGoogleDriveLink(raw: unknown): DriveLinkResult {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, error: 'Google Drive link is required' };
  }
  const value = raw.trim();
  if (value.length > DRIVE_URL_MAX_LENGTH) {
    return { ok: false, error: `Google Drive link must be at most ${DRIVE_URL_MAX_LENGTH} characters` };
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: 'Enter a valid Google Drive link (https://drive.google.com/...)' };
  }

  if (url.protocol !== 'https:') {
    return { ok: false, error: 'Google Drive link must use https' };
  }
  if (url.username || url.password) {
    return { ok: false, error: 'Google Drive link must not contain credentials' };
  }
  if (url.port) {
    return { ok: false, error: 'Google Drive link must not contain a port' };
  }
  if (!DRIVE_HOSTS.has(url.hostname.toLowerCase())) {
    return { ok: false, error: 'Only Google Drive or Google Docs links (drive.google.com, docs.google.com) are allowed' };
  }

  let fileId: string | null = null;
  for (const pattern of DRIVE_PATH_PATTERNS) {
    const match = pattern.exec(url.pathname);
    if (match) {
      fileId = match[1];
      break;
    }
  }
  if (!fileId && url.hostname.toLowerCase() === 'drive.google.com' && /^\/(open|uc)\/?$/.test(url.pathname)) {
    const id = url.searchParams.get('id');
    if (id && /^[A-Za-z0-9_-]{10,}$/.test(id)) fileId = id;
  }
  if (!fileId) {
    return { ok: false, error: 'Link must point to a specific Google Drive file or folder' };
  }

  return { ok: true, url: url.toString(), fileId };
}

export type RemarksResult = { ok: true; value: string } | { ok: false; error: string };

export function validateRemarks(raw: unknown, label = 'Remarks'): RemarksResult {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value.length < REMARKS_MIN_LENGTH) {
    return { ok: false, error: `${label} are required (at least ${REMARKS_MIN_LENGTH} characters)` };
  }
  if (value.length > REMARKS_MAX_LENGTH) {
    return { ok: false, error: `${label} must be at most ${REMARKS_MAX_LENGTH} characters` };
  }
  return { ok: true, value };
}

/** Same rule as the auth middleware bypass: CEO / Super Admin / Admin. */
export function isSuperAdminRoleName(roleName: string | null | undefined): boolean {
  const r = (roleName || '').toUpperCase().trim();
  return r.includes('SUPER') || r.includes('CEO') || r === 'ADMIN' || r === 'SUPER_ADMIN';
}

/** Roles that carry administrator-level access. Never assigned by default or by non-super-admins. */
export function isPrivilegedRoleName(roleName: string | null | undefined): boolean {
  const r = (roleName || '').toUpperCase().trim();
  return isSuperAdminRoleName(r) || r.includes('ADMIN');
}

export function canAssignRole(requesterRoleName: string | null | undefined, targetRoleName: string): boolean {
  if (!isPrivilegedRoleName(targetRoleName)) return true;
  return isSuperAdminRoleName(requesterRoleName);
}

export function hasPermission(
  user: { roleName?: string | null; permissions?: string[] } | undefined,
  permission: string,
): boolean {
  if (!user) return false;
  if (isSuperAdminRoleName(user.roleName)) return true;
  return (user.permissions || []).includes(permission);
}

/** Display state of a contract: an ACTIVE contract whose end date passed is shown as EXPIRED. */
export function contractDisplayStatus(
  contract: { status: string; endDate: Date | string | null },
  now: Date = new Date(),
): string {
  // The end date is inclusive: a contract ending today is still in force until the day is over.
  if (contract.status === 'ACTIVE' && contract.endDate && new Date(contract.endDate).getTime() + 24 * 60 * 60 * 1000 <= now.getTime()) {
    return 'EXPIRED';
  }
  return contract.status;
}
