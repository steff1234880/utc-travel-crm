import { randomUUID } from 'crypto';
import prisma from '../utils/prisma';
import { assignLeadAutomatically } from './leadAssignmentService';
import { resolveDefaultPipelineStageId } from './pipelineStageService';
import { generateUniqueEnquiryReference } from './enquiryReferenceService';
import { GRAPH_API_BASE, fetchJson, listMetaAccounts } from './metaService';
import { decryptToken } from '../utils/metaCrypto';

const META_LEAD_QUEUE_PREFIX = 'META_LEAD_Q:';
const META_LEAD_LEASE_PREFIX = 'META_LEAD_LEASE:';
const META_LEAD_MAX_ATTEMPTS = 5;
const META_LEAD_LEASE_TIMEOUT_MS = 2 * 60 * 1000;
const META_LEAD_SWEEP_INTERVAL_MS = 30 * 1000;
/** Cap for answers copied into customer / enquiry columns; the full answer stays in the lead row's rawPayload. */
const META_LEAD_MAPPED_VALUE_MAX = 2000;

let recoveryTimer: NodeJS.Timeout | null = null;

// Optional test hooks for isolated PostgreSQL testing (never used in production)
type LeadFetchHook = (leadgenId: string, pageId?: string) => Promise<any>;
let customLeadFetchHook: LeadFetchHook | null = null;

export function __setMetaLeadFetchTestHook(hook: LeadFetchHook | null): void {
  customLeadFetchHook = hook;
}

export interface MetaLeadgenPayload {
  leadgen_id: string;
  form_id?: string;
  page_id?: string;
  ad_id?: string;
  adgroup_id?: string;
  created_time?: number | string;
}

function logMetaLeadStep(step: string, meta: Record<string, any>): void {
  const entry = {
    service: 'MetaLeadAds',
    step,
    timestamp: new Date().toISOString(),
    ...meta,
  };
  if (step.includes('FAILED') || step.includes('ERROR')) {
    console.error(`[Meta Lead Ads] ${JSON.stringify(entry)}`);
  } else {
    console.log(`[Meta Lead Ads] ${JSON.stringify(entry)}`);
  }
}

function maskPhone(phone?: string | null): string {
  if (!phone) return 'none';
  const d = phone.replace(/\D/g, '');
  if (d.length >= 6) return `+${d.slice(0, 2)}***${d.slice(-4)}`;
  return '***';
}

/**
 * Fetch full lead details from Meta Graph API including platform (fb/ig),
 * campaign, ad, form, and field_data.
 */
export async function fetchFullMetaLeadDetails(leadgenId: string, pageId?: string): Promise<any> {
  if (customLeadFetchHook) {
    return customLeadFetchHook(leadgenId, pageId);
  }

  const accounts = await listMetaAccounts();
  const fbAccount =
    (pageId ? accounts.find((a) => a.platform === 'FACEBOOK' && a.accountId === pageId) : null) ||
    accounts.find((a) => a.platform === 'FACEBOOK' && a.status === 'CONNECTED') ||
    accounts.find((a) => a.platform === 'FACEBOOK');

  if (!fbAccount?.accessToken) {
    throw new Error('No connected Facebook Page access token available in MetaAccount');
  }

  if (fbAccount.tokenExpiresAt && new Date(fbAccount.tokenExpiresAt) < new Date()) {
    throw new Error('Facebook Page access token has expired; client re-authorization required');
  }

  const token = decryptToken(fbAccount.accessToken);
  const fields = [
    'id',
    'created_time',
    'field_data',
    'ad_id',
    'ad_name',
    'adset_id',
    'adset_name',
    'campaign_id',
    'campaign_name',
    'form_id',
    'platform',
    'is_organic',
  ].join(',');

  const url = `${GRAPH_API_BASE}/${encodeURIComponent(leadgenId)}?fields=${fields}&access_token=${encodeURIComponent(token)}`;
  const leadDetails = await fetchJson(url);

  // Best-effort fetch of Lead Form name if form_id is present
  const formId = leadDetails?.form_id;
  if (formId && !leadDetails.form_name) {
    try {
      const formUrl = `${GRAPH_API_BASE}/${encodeURIComponent(formId)}?fields=id,name&access_token=${encodeURIComponent(token)}`;
      const formRes = await fetchJson(formUrl);
      if (formRes?.name) leadDetails.form_name = formRes.name;
    } catch {
      // Non-fatal: continue with form_id only
    }
  }

  if (!leadDetails.page_name && fbAccount.accountName) {
    leadDetails.page_name = fbAccount.accountName;
  }

  return leadDetails;
}

/**
 * Step 1: Durably enqueue a Meta leadgen webhook event BEFORE returning HTTP 200.
 */
export async function enqueueMetaLeadgenEvent(payload: MetaLeadgenPayload): Promise<{ recordId: string; alreadyQueued: boolean }> {
  const leadgenId = String(payload.leadgen_id || '').trim();
  if (!leadgenId) {
    throw new Error('Missing leadgen_id in Meta leadgen payload');
  }

  // Avoid creating duplicate queue rows for the exact same leadgenId
  const existing = await prisma.metaMessage.findFirst({
    where: { platform: 'META_LEADGEN', externalId: leadgenId },
    select: { id: true, status: true },
  });

  if (existing) {
    logMetaLeadStep('LEADGEN_ALREADY_ENQUEUED', { leadgenId, recordId: existing.id, status: existing.status });
    return { recordId: existing.id, alreadyQueued: true };
  }

  const record = await prisma.metaMessage.create({
    data: {
      platform: 'META_LEADGEN',
      externalId: leadgenId,
      senderId: payload.page_id || 'META_PAGE',
      recipientId: payload.form_id || 'META_FORM',
      direction: 'INBOUND',
      type: 'LEADGEN',
      content: `Meta Leadgen Event (${leadgenId})`,
      status: 'RECEIVED',
      errorCode: `${META_LEAD_QUEUE_PREFIX}0`,
      rawPayload: payload as any,
    },
  });

  logMetaLeadStep('LEADGEN_ENQUEUED', { leadgenId, recordId: record.id, pageId: payload.page_id, formId: payload.form_id });
  return { recordId: record.id, alreadyQueued: false };
}

/**
 * Queue-row type for leads delivered by an approved third-party connector (Make, Zapier, Pabbly, LeadsBridge)
 * through POST /api/integrations/lead-ads. Only rows created by that authenticated endpoint carry this type,
 * so lead details stored in their payload are trusted; Meta webhook rows (type LEADGEN) are always re-fetched
 * from the Graph API.
 */
export const CONNECTOR_LEADGEN_TYPE = 'LEADGEN_CONNECTOR';

/** Lead details in the same shape the Graph API returns for GET /{leadgen-id}. */
export interface ConnectorLeadDetails {
  id: string;
  created_time?: string;
  platform?: string;
  is_organic?: boolean;
  page_id?: string;
  page_name?: string;
  form_id?: string;
  form_name?: string;
  ad_id?: string;
  ad_name?: string;
  adset_id?: string;
  adset_name?: string;
  campaign_id?: string;
  campaign_name?: string;
  field_data: Array<{ name: string; values: string[] }>;
}

/**
 * Durably enqueue a lead received from an authenticated connector. It goes through the same processing as a
 * Meta webhook lead (customer match, enquiry, sales lead, round-robin assignment, MetaProcessedEvent dedupe),
 * so a lead that also arrives through the Meta webhook is only imported once.
 */
export async function enqueueConnectorLeadEvent(details: ConnectorLeadDetails): Promise<{ recordId: string; alreadyQueued: boolean }> {
  const leadgenId = String(details.id || '').trim();
  if (!leadgenId) {
    throw new Error('Missing lead id in connector payload');
  }
  // Separate externalId namespace so a Meta webhook row for the same lead never blocks the connector row.
  const externalId = `connector:${leadgenId}`;

  const existing = await prisma.metaMessage.findFirst({
    where: { platform: 'META_LEADGEN', externalId },
    select: { id: true, status: true },
  });
  if (existing) {
    logMetaLeadStep('CONNECTOR_LEAD_ALREADY_ENQUEUED', { leadgenId, recordId: existing.id, status: existing.status });
    return { recordId: existing.id, alreadyQueued: true };
  }

  const payload = {
    leadgen_id: leadgenId,
    page_id: details.page_id,
    form_id: details.form_id,
    ad_id: details.ad_id,
    created_time: details.created_time,
    connector_details: details,
  };

  const record = await prisma.metaMessage.create({
    data: {
      platform: 'META_LEADGEN',
      externalId,
      senderId: details.page_id || 'META_PAGE',
      recipientId: details.form_id || 'META_FORM',
      direction: 'INBOUND',
      type: CONNECTOR_LEADGEN_TYPE,
      content: `Connector Lead Event (${leadgenId})`,
      status: 'RECEIVED',
      errorCode: `${META_LEAD_QUEUE_PREFIX}0`,
      rawPayload: payload as any,
    },
  });

  logMetaLeadStep('CONNECTOR_LEAD_ENQUEUED', { leadgenId, recordId: record.id, pageId: details.page_id, formId: details.form_id });
  return { recordId: record.id, alreadyQueued: false };
}

/**
 * Claim a queued or expired-lease META_LEADGEN record atomically.
 */
async function claimMetaLeadRecord(recordId: string): Promise<{ leaseTag: string; attempt: number; rawPayload: any; type: string } | null> {
  const row = await prisma.metaMessage.findUnique({ where: { id: recordId } });
  if (!row || row.platform !== 'META_LEADGEN' || !row.errorCode) return null;

  let nextAttempt = 1;
  if (row.errorCode.startsWith(META_LEAD_QUEUE_PREFIX)) {
    const prev = parseInt(row.errorCode.slice(META_LEAD_QUEUE_PREFIX.length), 10) || 0;
    nextAttempt = prev + 1;
  } else if (row.errorCode.startsWith(META_LEAD_LEASE_PREFIX)) {
    if (Date.now() - row.updatedAt.getTime() < META_LEAD_LEASE_TIMEOUT_MS) {
      return null; // Lease still active
    }
    const parts = row.errorCode.slice(META_LEAD_LEASE_PREFIX.length).split(':');
    nextAttempt = (parseInt(parts[0], 10) || 0) + 1;
  } else {
    return null;
  }

  const leaseTag = `${META_LEAD_LEASE_PREFIX}${nextAttempt}:${randomUUID()}`;
  const claimed = await prisma.metaMessage.updateMany({
    where: { id: recordId, errorCode: row.errorCode },
    data: { errorCode: leaseTag, updatedAt: new Date() },
  });

  if (claimed.count === 0) return null;
  return { leaseTag, attempt: nextAttempt, rawPayload: row.rawPayload, type: row.type };
}

/**
 * Process a single claimed META_LEADGEN record: fetch from Graph API, create Customer/Enquiry/SalesLead,
 * assign via existing round-robin, and record idempotency in one PostgreSQL transaction.
 */
export async function processMetaLeadRecord(recordId: string): Promise<void> {
  const claimed = await claimMetaLeadRecord(recordId);
  if (!claimed) return;

  const { leaseTag, attempt, rawPayload, type } = claimed;
  const payload = (rawPayload || {}) as MetaLeadgenPayload & { connector_details?: ConnectorLeadDetails };
  const leadgenId = String(payload.leadgen_id || '').trim();
  const fromConnector = type === CONNECTOR_LEADGEN_TYPE && !!payload.connector_details;

  logMetaLeadStep('PROCESSING_STARTED', { recordId, leadgenId, attempt, via: fromConnector ? 'connector' : 'graph' });

  try {
    // Connector rows already carry the lead details (authenticated at the endpoint); webhook rows are fetched.
    const details = fromConnector
      ? payload.connector_details
      : await fetchFullMetaLeadDetails(leadgenId, payload.page_id);

    // Detect platform: Meta Graph API returns 'ig' for Instagram, 'fb' (or omitted) for Facebook
    const rawPlatform = String(details?.platform || '').toLowerCase();
    const isInstagram = rawPlatform === 'ig' || rawPlatform === 'instagram';
    const platformLabel = isInstagram ? 'Instagram' : 'Facebook';
    const sourceName = isInstagram ? 'Instagram Lead Ad' : 'Facebook Lead Ad';

    // Parse field_data
    let fullName = '';
    let firstNameField = '';
    let lastNameField = '';
    let email = '';
    let phone = '';
    let destination = '';
    let customMessage = '';

    const fieldData = Array.isArray(details?.field_data) ? details.field_data : [];
    for (const f of fieldData) {
      const key = String(f?.name || '').toLowerCase();
      const val = String(Array.isArray(f?.values) ? f.values[0] || '' : f?.value || '').trim().slice(0, META_LEAD_MAPPED_VALUE_MAX);
      if (!val) continue;
      if (key === 'full_name' || (key.includes('name') && !key.includes('first') && !key.includes('last'))) {
        fullName = fullName || val;
      } else if (key.includes('first_name')) {
        firstNameField = firstNameField || val;
      } else if (key.includes('last_name')) {
        lastNameField = lastNameField || val;
      } else if (key.includes('email') && val.includes('@')) {
        email = email || val.toLowerCase();
      } else if (key.includes('phone') || key.includes('mobile') || key.includes('whatsapp')) {
        phone = phone || val;
      } else if (key.includes('destination') || key.includes('city') || key.includes('location')) {
        destination = destination || val;
      } else if (key.includes('message') || key.includes('comment') || key.includes('travel') || key.includes('interest')) {
        customMessage = customMessage ? `${customMessage} | ${f.name}: ${val}` : `${f.name}: ${val}`;
      }
    }

    const resolvedName = fullName || `${firstNameField} ${lastNameField}`.trim() || `${platformLabel} Lead ${leadgenId.slice(-4)}`;
    const nameParts = resolvedName.trim().split(/\s+/);
    const firstName = firstNameField || nameParts[0] || platformLabel;
    const lastName = lastNameField || nameParts.slice(1).join(' ') || 'Lead';

    const digitsOnly = phone.replace(/\D/g, '');
    const hasValidPhone = digitsOnly.length >= 10 && digitsOnly.length <= 15;
    const phoneFormatted = hasValidPhone ? `+${digitsOnly}` : null;
    const last10 = hasValidPhone ? digitsOnly.slice(-10) : '';
    const resolvedEmail = email || `lead.${leadgenId}@${isInstagram ? 'instagram' : 'facebook'}.utctravel.com`;

    const campaignName = details?.campaign_name || '';
    const campaignId = details?.campaign_id || '';
    const adName = details?.ad_name || '';
    const adId = details?.ad_id || payload.ad_id || '';
    const formName = details?.form_name || '';
    const formId = details?.form_id || payload.form_id || '';
    const pageName = details?.page_name || '';
    const pageId = payload.page_id || '';
    const createdTime = details?.created_time || (payload.created_time ? new Date(Number(payload.created_time) * 1000).toISOString() : new Date().toISOString());

    const metadataLines = [
      `Platform: ${platformLabel}`,
      `Meta Lead ID: ${leadgenId}`,
      campaignName ? `Campaign: ${campaignName}` : null,
      campaignId ? `Campaign ID: ${campaignId}` : null,
      adName ? `Ad: ${adName}` : null,
      adId ? `Ad ID: ${adId}` : null,
      formName ? `Form: ${formName}` : null,
      formId ? `Form ID: ${formId}` : null,
      pageName ? `Page: ${pageName}` : (pageId ? `Page ID: ${pageId}` : null),
      `Lead Created: ${createdTime}`,
      customMessage ? `Form Answers: ${customMessage}` : null,
    ].filter(Boolean).join('\n');

    const eventId = `leadgen:${leadgenId}`;
    const lockKey = `meta_lead:${last10 || resolvedEmail}`;

    const outcome = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;

      const existingEvent = await tx.metaProcessedEvent.findUnique({ where: { eventId } });
      if (existingEvent) {
        await tx.metaMessage.updateMany({
          where: { id: recordId, errorCode: leaseTag },
          data: { status: 'DUPLICATE', errorCode: null, errorMessage: `Duplicate leadgen ${leadgenId}` },
        });
        return { status: 'DUPLICATE' as const };
      }

      // Find or create Customer by phone or email
      const customerOr: any[] = [{ email: resolvedEmail }];
      if (last10) {
        customerOr.push({ phone: { contains: last10 } });
        customerOr.push({ whatsappNumber: { contains: last10 } });
      }
      let customer = await tx.customer.findFirst({
        where: { OR: customerOr },
        orderBy: { createdAt: 'asc' },
      });

      if (!customer) {
        customer = await tx.customer.create({
          data: {
            firstName,
            lastName,
            email: resolvedEmail,
            phone: phoneFormatted,
            whatsappNumber: phoneFormatted,
          },
        });
      }

      const referenceNumber = await generateUniqueEnquiryReference();
      const resolvedDestination = destination || campaignName || 'General Enquiry';

      const enquiry = await tx.enquiry.create({
        data: {
          referenceNumber,
          source: sourceName,
          status: 'NEW',
          customerId: customer.id,
          destination: resolvedDestination,
          message: metadataLines,
          preferredContact: hasValidPhone ? 'PHONE' : 'EMAIL',
        },
      });

      const pipelineStageId = await resolveDefaultPipelineStageId(undefined, tx);
      const salesLead = await tx.salesLead.create({
        data: {
          title: `${sourceName}: ${resolvedDestination} (${enquiry.referenceNumber})`,
          source: sourceName,
          status: 'NEW',
          customerId: customer.id,
          pipelineStageId,
          enquiryId: enquiry.id,
          requirements: {
            create: {
              destination: resolvedDestination,
              notes: metadataLines,
            },
          },
        },
      });

      const assignResult = await assignLeadAutomatically(salesLead.id, tx);
      // assignLeadAutomatically already links the enquiry to the assignee; only add the row if it is missing
      // (avoids a duplicate EnquiryAssignment per lead).
      const alreadyAssigned = assignResult?.assignedTo?.id
        ? await tx.enquiryAssignment.findFirst({ where: { enquiryId: enquiry.id, employeeId: assignResult.assignedTo.id } })
        : null;
      if (assignResult?.assignedTo?.id && !alreadyAssigned) {
        await tx.enquiryAssignment.create({
          data: {
            enquiryId: enquiry.id,
            employeeId: assignResult.assignedTo.id,
          },
        }).catch(() => {});
      }

      await tx.metaProcessedEvent.create({
        data: {
          eventId,
          eventType: 'LEADGEN',
          payloadSummary: `${sourceName} | ${leadgenId} | ${maskPhone(phoneFormatted)}`,
        },
      });

      await tx.metaMessage.updateMany({
        where: { id: recordId, errorCode: leaseTag },
        data: {
          status: 'DELIVERED',
          senderName: resolvedName,
          content: `${sourceName}: ${resolvedDestination}`,
          customerId: customer.id,
          enquiryId: enquiry.id,
          errorCode: null,
          errorMessage: null,
          // Keep the complete fetched lead (all form questions and answers); connector rows already hold theirs.
          ...(fromConnector ? {} : { rawPayload: { ...payload, graph_details: details } as any }),
        },
      });

      return { status: 'DELIVERED' as const, customerId: customer.id, enquiryId: enquiry.id, source: sourceName };
    }, { maxWait: 10000, timeout: 25000 });

    logMetaLeadStep('PROCESSING_COMPLETED', { recordId, leadgenId, ...outcome });
  } catch (err: any) {
    const errMsg = err?.response?.data?.error?.message || err?.message || String(err);
    const willRetry = attempt < META_LEAD_MAX_ATTEMPTS;

    await prisma.metaMessage.updateMany({
      where: { id: recordId, errorCode: leaseTag },
      data: {
        status: willRetry ? 'RECEIVED' : 'FAILED',
        errorCode: willRetry ? `${META_LEAD_QUEUE_PREFIX}${attempt}` : null,
        errorMessage: errMsg.slice(0, 500),
      },
    }).catch(() => {});

    logMetaLeadStep('PROCESSING_FAILED', { recordId, leadgenId, attempt, willRetry, error: errMsg });
  }
}

/**
 * Recover any pending or lease-expired META_LEADGEN records (called on startup and periodically).
 */
export async function recoverPendingMetaLeadEvents(): Promise<number> {
  const pending = await prisma.metaMessage.findMany({
    where: {
      platform: 'META_LEADGEN',
      OR: [
        { errorCode: { startsWith: META_LEAD_QUEUE_PREFIX } },
        {
          errorCode: { startsWith: META_LEAD_LEASE_PREFIX },
          updatedAt: { lt: new Date(Date.now() - META_LEAD_LEASE_TIMEOUT_MS) },
        },
      ],
    },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
    take: 25,
  });

  for (const row of pending) {
    await processMetaLeadRecord(row.id);
  }
  return pending.length;
}

/** Only FAILED leadgen events received within this window are recovered; older ones are left as they are. */
export const META_LEAD_RECOVERY_WINDOW_DAYS = 14;

/**
 * Put META_LEADGEN records that exhausted their retries back in the queue (e.g. after the Facebook Page is
 * reconnected with a working token). Only records created within the last META_LEAD_RECOVERY_WINDOW_DAYS
 * days are re-queued; older rows are left alone.
 * Duplicate-safe: processing skips any leadgen ID already recorded in MetaProcessedEvent.
 */
export async function requeueFailedMetaLeadEvents(): Promise<number> {
  const result = await prisma.metaMessage.updateMany({
    where: {
      platform: 'META_LEADGEN',
      status: 'FAILED',
      errorCode: null,
      createdAt: { gte: new Date(Date.now() - META_LEAD_RECOVERY_WINDOW_DAYS * 24 * 3600 * 1000) },
    },
    data: { status: 'RECEIVED', errorCode: `${META_LEAD_QUEUE_PREFIX}0` },
  });
  if (result.count > 0) {
    logMetaLeadStep('LEADGEN_REQUEUED', { count: result.count });
    recoverPendingMetaLeadEvents().catch((err) => {
      console.warn('[Meta Lead Ads] Re-queue recovery warning:', err?.message || err);
    });
  }
  return result.count;
}

export function startMetaLeadAdsRecovery(): void {
  if (recoveryTimer) return;
  recoverPendingMetaLeadEvents().catch((err) => {
    console.warn('[Meta Lead Ads] Initial recovery warning:', err?.message || err);
  });
  recoveryTimer = setInterval(() => {
    recoverPendingMetaLeadEvents().catch((err) => {
      console.warn('[Meta Lead Ads] Periodic recovery warning:', err?.message || err);
    });
  }, META_LEAD_SWEEP_INTERVAL_MS);
  if (recoveryTimer.unref) recoveryTimer.unref();
}

export function stopMetaLeadAdsRecovery(): void {
  if (recoveryTimer) {
    clearInterval(recoveryTimer);
    recoveryTimer = null;
  }
}

