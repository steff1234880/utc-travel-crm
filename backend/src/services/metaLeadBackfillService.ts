import prisma from '../utils/prisma';
import { decryptToken } from '../utils/metaCrypto';
import { GRAPH_API_BASE, fetchJson, listMetaAccounts } from './metaService';
import { enqueueMetaLeadgenEvent, processMetaLeadRecord } from './metaLeadAdsService';

/**
 * Admin-only historical backfill of Facebook / Instagram Lead Ads.
 *
 * Reads the connected Page's lead forms and their leads from the Meta Graph API for a chosen date range and
 * feeds each lead ID into the SAME durable queue the leadgen webhook uses (enqueueMetaLeadgenEvent), so
 * customer matching, enquiry/sales-lead creation, round-robin assignment and duplicate protection are
 * exactly those of a live webhook delivery. Nothing here changes the webhook, the processor's assignment
 * logic, or the 14-day failed-event recovery window.
 *
 * Dry run is the default: it only reads from Meta and the CRM and reports what an import would do.
 */

/** Meta keeps Lead Ads leads for 90 days; older leads cannot be retrieved. */
export const META_LEAD_RETENTION_DAYS = 90;
/** An existing CRM enquiry for the same phone created this long before the lead (or later) counts as "already in CRM". */
export const EXISTING_ENQUIRY_LOOKBACK_DAYS = 7;
const MAX_PAGES_PER_LIST = 50;
const DAY_MS = 24 * 3600 * 1000;

export type BackfillLeadStatus =
  | 'WOULD_IMPORT'
  | 'IMPORTED'
  | 'ALREADY_PROCESSED'
  | 'ALREADY_QUEUED'
  | 'SKIPPED_EXISTING_ENQUIRY'
  | 'SKIPPED_NOT_TARGET'
  | 'FAILED';

export interface BackfillOptions {
  since: Date;
  until: Date;
  /** Only import leads whose phone (last 10 digits) is in this list. Omit to import every lead in range. */
  phones?: string[];
  /** Restrict to these lead form IDs. Omit to scan every form on the Page. */
  formIds?: string[];
  /** Page ID to backfill; defaults to the connected Facebook Page. */
  pageId?: string;
  /** true (default): report only, write nothing. false: enqueue and process. */
  dryRun?: boolean;
  /** Import even if the phone already has a CRM enquiry around the lead's time (default false). */
  includeExistingCustomers?: boolean;
}

export interface BackfillLeadResult {
  leadgenId: string;
  formId: string;
  formName?: string;
  createdTime: string;
  platform: 'Facebook' | 'Instagram';
  phoneLast4: string;
  matchedTargetPhone: boolean;
  status: BackfillLeadStatus;
  detail?: string;
  enquiryId?: string;
}

export interface BackfillReport {
  dryRun: boolean;
  pageId: string;
  pageName: string;
  since: string;
  until: string;
  formsScanned: number;
  leadsInRange: number;
  results: BackfillLeadResult[];
  targetPhones?: Array<{ phoneLast4: string; foundAtMeta: boolean; leadgenIds: string[] }>;
  summary: Record<BackfillLeadStatus, number>;
}

export class BackfillValidationError extends Error {}

let backfillRunning = false;

/** Last 10 digits of a phone number ('+91 98765-43210' -> '9876543210'); '' if fewer than 10 digits. */
export function normalizePhoneLast10(raw: unknown): string {
  const digits = String(raw ?? '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

function last4(p: string): string {
  return p ? p.slice(-4) : '';
}

function redactUrl(url: string): string {
  return url.replace(/access_token=[^&]+/g, 'access_token=***');
}

function graphError(err: any): string {
  return err?.response?.data?.error?.message || err?.message || String(err);
}

export function validateBackfillRange(since: Date, until: Date, now: Date = new Date()): void {
  if (!(since instanceof Date) || isNaN(since.getTime()) || !(until instanceof Date) || isNaN(until.getTime())) {
    throw new BackfillValidationError('since and until must be valid dates (ISO 8601)');
  }
  if (since >= until) throw new BackfillValidationError('since must be before until');
  if (until.getTime() > now.getTime() + 60_000) throw new BackfillValidationError('until cannot be in the future');
  const oldest = now.getTime() - META_LEAD_RETENTION_DAYS * DAY_MS;
  if (since.getTime() < oldest) {
    throw new BackfillValidationError(`since cannot be more than ${META_LEAD_RETENTION_DAYS} days ago (Meta lead retention limit)`);
  }
}

/** Follow Graph API cursor pagination for a list endpoint. */
async function listAll(url: string): Promise<any[]> {
  const items: any[] = [];
  let next: string | undefined = url;
  for (let page = 0; next && page < MAX_PAGES_PER_LIST; page++) {
    let res: any;
    try {
      res = await fetchJson(next);
    } catch (err) {
      throw new Error(`Meta Graph API request failed (${redactUrl(next.split('?')[0])}): ${graphError(err)}`);
    }
    if (Array.isArray(res?.data)) items.push(...res.data);
    next = res?.paging?.next;
  }
  return items;
}

export async function listPageLeadForms(pageId: string, token: string): Promise<any[]> {
  const url = `${GRAPH_API_BASE}/${encodeURIComponent(pageId)}/leadgen_forms?fields=id,name,status,leads_count,created_time&limit=100&access_token=${encodeURIComponent(token)}`;
  return listAll(url);
}

export async function listFormLeads(formId: string, token: string, since: Date, until: Date): Promise<any[]> {
  const filtering = JSON.stringify([
    { field: 'time_created', operator: 'GREATER_THAN', value: Math.floor(since.getTime() / 1000) - 1 },
    { field: 'time_created', operator: 'LESS_THAN', value: Math.floor(until.getTime() / 1000) + 1 },
  ]);
  const fields = 'id,created_time,ad_id,adset_id,campaign_id,form_id,platform,is_organic,field_data';
  const url = `${GRAPH_API_BASE}/${encodeURIComponent(formId)}/leads?fields=${fields}&filtering=${encodeURIComponent(filtering)}&limit=100&access_token=${encodeURIComponent(token)}`;
  const leads = await listAll(url);
  // Enforce the range locally as well, in case the filter is ignored.
  return leads.filter((l) => {
    const t = new Date(l?.created_time).getTime();
    return !isNaN(t) && t >= since.getTime() && t <= until.getTime();
  });
}

function leadPhoneLast10(lead: any): string {
  for (const f of Array.isArray(lead?.field_data) ? lead.field_data : []) {
    const key = String(f?.name || '').toLowerCase();
    if (key.includes('phone') || key.includes('mobile') || key.includes('whatsapp')) {
      const v = normalizePhoneLast10(Array.isArray(f?.values) ? f.values[0] : f?.value);
      if (v) return v;
    }
  }
  return '';
}

async function resolvePage(pageId?: string): Promise<{ pageId: string; pageName: string; token: string }> {
  const accounts = await listMetaAccounts();
  const page = accounts.find(
    (a) => a.platform === 'FACEBOOK' && a.status === 'CONNECTED' && a.accessToken && /^\d+$/.test(String(a.accountId)) && (!pageId || a.accountId === pageId),
  );
  if (!page) {
    throw new BackfillValidationError(pageId ? `Facebook Page ${pageId} is not connected` : 'No connected Facebook Page with an access token');
  }
  if (page.tokenExpiresAt && new Date(page.tokenExpiresAt) < new Date()) {
    throw new BackfillValidationError('The Facebook Page access token has expired; reconnect the Page first');
  }
  const token = decryptToken(page.accessToken);
  if (!token) throw new BackfillValidationError('The Facebook Page access token could not be read');
  return { pageId: String(page.accountId), pageName: page.accountName, token };
}

/** True if a customer with this phone already has an enquiry created on/after (leadTime - lookback). */
async function phoneHasEnquiryAround(phoneLast10: string, leadTime: Date): Promise<boolean> {
  if (!phoneLast10) return false;
  const after = new Date(leadTime.getTime() - EXISTING_ENQUIRY_LOOKBACK_DAYS * DAY_MS);
  const rows = await prisma.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n
    FROM "Enquiry" e JOIN "Customer" c ON c.id = e."customerId"
    WHERE (right(regexp_replace(coalesce(c.phone, ''), '\\D', '', 'g'), 10) = ${phoneLast10}
        OR right(regexp_replace(coalesce(c."whatsappNumber", ''), '\\D', '', 'g'), 10) = ${phoneLast10})
      AND e."createdAt" >= ${after}`;
  return (rows[0]?.n ?? 0) > 0;
}

export async function runMetaLeadBackfill(opts: BackfillOptions): Promise<BackfillReport> {
  const dryRun = opts.dryRun !== false;
  validateBackfillRange(opts.since, opts.until);
  const targets = (opts.phones || []).map(normalizePhoneLast10);
  if (opts.phones && targets.some((p) => !p)) {
    throw new BackfillValidationError('Every phone number must have at least 10 digits');
  }
  const targetSet = new Set(targets);

  if (backfillRunning) throw new BackfillValidationError('A Lead Ads backfill is already running');
  backfillRunning = true;
  try {
    const { pageId, pageName, token } = await resolvePage(opts.pageId);
    let forms = await listPageLeadForms(pageId, token);
    if (opts.formIds?.length) forms = forms.filter((f) => opts.formIds!.includes(String(f.id)));

    const results: BackfillLeadResult[] = [];
    // Full normalised phone per lead, kept in memory only (reports expose the last 4 digits).
    const phoneByLead = new Map<string, string>();
    let leadsInRange = 0;

    for (const form of forms) {
      const leads = await listFormLeads(String(form.id), token, opts.since, opts.until);
      leadsInRange += leads.length;
      // Oldest first, so round-robin assigns in the order customers submitted.
      leads.sort((a, b) => new Date(a.created_time).getTime() - new Date(b.created_time).getTime());

      for (const lead of leads) {
        const leadgenId = String(lead.id);
        const phone = leadPhoneLast10(lead);
        phoneByLead.set(leadgenId, phone);
        const rawPlatform = String(lead.platform || '').toLowerCase();
        const result: BackfillLeadResult = {
          leadgenId,
          formId: String(form.id),
          formName: form.name,
          createdTime: new Date(lead.created_time).toISOString(),
          platform: rawPlatform === 'ig' || rawPlatform === 'instagram' ? 'Instagram' : 'Facebook',
          phoneLast4: last4(phone),
          matchedTargetPhone: !!phone && targetSet.has(phone),
          status: 'WOULD_IMPORT',
        };
        results.push(result);

        if (targetSet.size && !result.matchedTargetPhone) {
          result.status = 'SKIPPED_NOT_TARGET';
          continue;
        }
        if (await prisma.metaProcessedEvent.findUnique({ where: { eventId: `leadgen:${leadgenId}` } })) {
          result.status = 'ALREADY_PROCESSED';
          continue;
        }
        const queued = await prisma.metaMessage.findFirst({
          where: { platform: 'META_LEADGEN', externalId: leadgenId },
          select: { status: true },
        });
        if (queued) {
          result.status = 'ALREADY_QUEUED';
          result.detail = `queue status ${queued.status}`;
          continue;
        }
        if (!opts.includeExistingCustomers && (await phoneHasEnquiryAround(phone, new Date(lead.created_time)))) {
          result.status = 'SKIPPED_EXISTING_ENQUIRY';
          result.detail = `this phone already has a CRM enquiry created within ${EXISTING_ENQUIRY_LOOKBACK_DAYS} days before the lead or later`;
          continue;
        }
        if (dryRun) continue;

        try {
          const { recordId } = await enqueueMetaLeadgenEvent({
            leadgen_id: leadgenId,
            page_id: pageId,
            form_id: String(lead.form_id || form.id),
            ad_id: lead.ad_id,
            adgroup_id: lead.adset_id,
            created_time: Math.floor(new Date(lead.created_time).getTime() / 1000),
            backfill: true,
          });
          await processMetaLeadRecord(recordId);
          const row = await prisma.metaMessage.findUnique({ where: { id: recordId }, select: { status: true, enquiryId: true, errorMessage: true } });
          if (row?.status === 'DELIVERED') {
            result.status = 'IMPORTED';
            result.enquiryId = row.enquiryId || undefined;
          } else if (row?.status === 'DUPLICATE') {
            result.status = 'ALREADY_PROCESSED';
          } else {
            // Left in the queue (will be retried by the normal sweep) or failed after retries.
            result.status = 'FAILED';
            result.detail = row?.errorMessage || `queue status ${row?.status}`;
          }
        } catch (err: any) {
          result.status = 'FAILED';
          result.detail = String(err?.message || err).slice(0, 300);
        }
      }
    }

    const summary = {
      WOULD_IMPORT: 0, IMPORTED: 0, ALREADY_PROCESSED: 0, ALREADY_QUEUED: 0, SKIPPED_EXISTING_ENQUIRY: 0, SKIPPED_NOT_TARGET: 0, FAILED: 0,
    } as Record<BackfillLeadStatus, number>;
    for (const r of results) summary[r.status]++;

    const report: BackfillReport = {
      dryRun,
      pageId,
      pageName,
      since: opts.since.toISOString(),
      until: opts.until.toISOString(),
      formsScanned: forms.length,
      leadsInRange,
      // Leads that are not targets are counted but not listed one by one.
      results: targetSet.size ? results.filter((r) => r.status !== 'SKIPPED_NOT_TARGET') : results,
      summary,
    };
    if (targetSet.size) {
      report.targetPhones = targets.map((p) => {
        const hits = results.filter((r) => phoneByLead.get(r.leadgenId) === p);
        return { phoneLast4: last4(p), foundAtMeta: hits.length > 0, leadgenIds: hits.map((h) => h.leadgenId) };
      });
    }

    console.log(`[Meta Lead Backfill] ${JSON.stringify({ dryRun, pageId, since: report.since, until: report.until, formsScanned: report.formsScanned, leadsInRange, summary })}`);
    return report;
  } finally {
    backfillRunning = false;
  }
}
