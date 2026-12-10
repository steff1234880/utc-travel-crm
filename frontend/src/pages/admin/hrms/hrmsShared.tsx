import type { ReactNode } from 'react';

/** Shared types, labels and small UI pieces for the HRMS onboarding pages. */

export const BRAND = '#8b182b';

export const DOCUMENT_TYPES: Record<string, string> = {
  ID_PROOF: 'ID Proof',
  ADDRESS_PROOF: 'Address Proof',
  PASSPORT: 'Passport',
  VISA: 'Visa',
  PHOTO: 'Photograph',
  RESUME: 'Resume / CV',
  EDUCATION_CERTIFICATE: 'Education Certificate',
  EXPERIENCE_LETTER: 'Experience Letter',
  RELIEVING_LETTER: 'Relieving Letter',
  OFFER_LETTER: 'Offer Letter',
  BANK_DETAILS: 'Bank Details',
  OTHER: 'Other',
};

export const CONTRACT_TYPES: Record<string, string> = {
  PERMANENT: 'Permanent',
  FIXED_TERM: 'Fixed Term',
  PROBATION: 'Probation',
  INTERNSHIP: 'Internship',
  CONSULTANT: 'Consultant',
};

export const EMPLOYMENT_TYPES: Record<string, string> = {
  FULL_TIME: 'Full Time',
  PART_TIME: 'Part Time',
  CONTRACT: 'Contract',
  INTERN: 'Intern',
};

export const ONBOARDING_STATUSES: Record<string, string> = {
  IN_PROGRESS: 'In Progress',
  ON_HOLD: 'On Hold',
  COMPLETED: 'Completed',
};

export const GENDERS: Record<string, string> = {
  MALE: 'Male',
  FEMALE: 'Female',
  OTHER: 'Other',
  PREFER_NOT_TO_SAY: 'Prefer not to say',
};

export interface Lookups {
  departments: { id: string; name: string }[];
  designations: { id: string; name: string; departmentId: string }[];
  managers: { id: string; employeeId: string; firstName: string; lastName: string; designation?: { name: string } | null }[];
  roles: { id: string; name: string; description?: string | null; privileged: boolean; assignable: boolean }[];
}

/** Mirrors the backend rule so users get instant feedback; the backend re-validates every link. */
export function checkDriveLink(raw: string): string | null {
  const value = raw.trim();
  if (!value) return 'Google Drive link is required';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'Enter a valid Google Drive link (https://drive.google.com/...)';
  }
  if (url.protocol !== 'https:') return 'Google Drive link must use https';
  const host = url.hostname.toLowerCase();
  if (host !== 'drive.google.com' && host !== 'docs.google.com') {
    return 'Only Google Drive or Google Docs links are allowed';
  }
  const id = '[A-Za-z0-9_-]{10,}';
  const ok =
    new RegExp(`^/file(?:/u/\\d+)?/d/${id}`).test(url.pathname) ||
    new RegExp(`^/drive(?:/u/\\d+)?/folders/${id}`).test(url.pathname) ||
    new RegExp(`^/(?:document|spreadsheets|presentation|forms|drawings)(?:/u/\\d+)?/d/(?:e/)?${id}`).test(url.pathname) ||
    (/^\/(open|uc)\/?$/.test(url.pathname) && new RegExp(`^${id}$`).test(url.searchParams.get('id') || ''));
  return ok ? null : 'Link must point to a specific Google Drive file or folder';
}

export function checkRemarks(raw: string, label = 'Remarks'): string | null {
  const v = raw.trim();
  if (v.length < 3) return `${label} are required (at least 3 characters)`;
  if (v.length > 1000) return `${label} must be at most 1000 characters`;
  return null;
}

export function apiError(error: unknown, fallback: string): string {
  const e = error as { response?: { data?: { message?: string; error?: string } } };
  return e?.response?.data?.message || e?.response?.data?.error || fallback;
}

export function formatDate(value?: string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' });
}

export function formatDateTime(value?: string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString(undefined, { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function toDateInput(value?: string | null): string {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

const BADGE_TONES: Record<string, string> = {
  ACTIVE: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  VERIFIED: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  COMPLETED: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  PENDING: 'bg-amber-50 text-amber-700 border-amber-200',
  IN_PROGRESS: 'bg-blue-50 text-blue-700 border-blue-200',
  ON_HOLD: 'bg-slate-100 text-slate-600 border-slate-200',
  SUPERSEDED: 'bg-slate-100 text-slate-600 border-slate-200',
  ARCHIVED: 'bg-slate-100 text-slate-500 border-slate-200',
  REJECTED: 'bg-red-50 text-red-700 border-red-200',
  TERMINATED: 'bg-red-50 text-red-700 border-red-200',
  EXPIRED: 'bg-orange-50 text-orange-700 border-orange-200',
  INACTIVE: 'bg-slate-100 text-slate-600 border-slate-200',
};

export function StatusBadge({ status, label }: { status: string; label?: string }) {
  const tone = BADGE_TONES[status] || 'bg-slate-100 text-slate-600 border-slate-200';
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold border whitespace-nowrap ${tone}`}>
      {label || status.replace(/_/g, ' ')}
    </span>
  );
}

export function Field({ label, required, error, hint, children }: { label: string; required?: boolean; error?: string | null; hint?: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="block text-xs font-bold text-slate-600 mb-1">
        {label} {required && <span className="text-red-500">*</span>}
      </span>
      {children}
      {hint && !error && <span className="block text-[11px] text-slate-400 mt-1">{hint}</span>}
      {error && <span className="block text-[11px] font-semibold text-red-600 mt-1">{error}</span>}
    </label>
  );
}

export const inputClass =
  'w-full border border-slate-200 rounded-xl px-3 py-2 text-sm text-slate-800 bg-white focus:outline-none focus:ring-2 focus:ring-[#8b182b]/40 focus:border-[#8b182b] disabled:bg-slate-50 disabled:text-slate-400';

export const primaryButton =
  'inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-[#8b182b] text-white text-sm font-bold shadow-sm hover:bg-[#741424] disabled:opacity-50 disabled:cursor-not-allowed';

export const secondaryButton =
  'inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl border border-slate-200 bg-white text-slate-700 text-sm font-bold hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed';

export function Alert({ tone, children }: { tone: 'error' | 'success' | 'info'; children: ReactNode }) {
  const cls =
    tone === 'error'
      ? 'bg-red-50 border-red-200 text-red-700'
      : tone === 'success'
        ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
        : 'bg-blue-50 border-blue-200 text-blue-700';
  return <div className={`border rounded-xl px-4 py-3 text-sm font-medium ${cls}`}>{children}</div>;
}

/** Opens Drive links in a new tab without passing the CRM as referrer or opener. */
export function DriveLink({ href, children }: { href: string; children?: ReactNode }) {
  if (!/^https:\/\/(drive|docs)\.google\.com\//i.test(href)) {
    return <span className="text-slate-400">Invalid link</span>;
  }
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="text-[#8b182b] font-semibold hover:underline break-all">
      {children || 'Open in Google Drive'}
    </a>
  );
}
