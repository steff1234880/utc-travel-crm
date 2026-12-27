import crypto from 'crypto';
import { Request, Response } from 'express';
import { z } from 'zod';
import {
  ConnectorLeadDetails,
  enqueueConnectorLeadEvent,
  processMetaLeadRecord,
} from '../services/metaLeadAdsService';

/**
 * Inbound endpoint for Facebook / Instagram Instant Form leads forwarded by an approved third-party connector
 * (Make, Zapier, Pabbly Connect, LeadsBridge). Those services use their own Meta-reviewed apps, so leads reach
 * the CRM without this CRM's Meta app being published.
 *
 * Security: every request must carry the shared secret from LEAD_ADS_CONNECTOR_SECRET in the
 * `X-UTC-Lead-Secret` header (or `Authorization: Bearer <secret>`). If the variable is unset or shorter than
 * MIN_SECRET_LENGTH the endpoint is disabled and answers 503.
 */
export const MIN_SECRET_LENGTH = 32;
const MAX_FIELDS = 60;
const MAX_QUESTION_LENGTH = 1000;

function configuredSecret(): string | null {
  const s = (process.env.LEAD_ADS_CONNECTOR_SECRET || '').trim();
  return s.length >= MIN_SECRET_LENGTH ? s : null;
}

function presentedSecret(req: Request): string {
  const header = req.get('x-utc-lead-secret');
  if (header) return header.trim();
  const auth = req.get('authorization') || '';
  return auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
}

/** Constant-time comparison (hashing first makes both buffers the same length). */
function secretMatches(given: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return given.length > 0 && crypto.timingSafeEqual(a, b);
}

const idLike = z.union([z.string(), z.number()]).transform((v) => String(v).trim()).pipe(z.string().max(300));
const optionalText = idLike.optional();
const scalarAnswer = z.union([z.string(), z.number(), z.boolean(), z.null()]);
// Answers are kept in full (request size is bounded by the JSON body limit); null / blank means "not answered".
const fieldValue = z
  .union([scalarAnswer, z.array(scalarAnswer)])
  .transform((v) => (Array.isArray(v) ? v : [v]).map((x) => (x === null ? '' : String(x).trim())).filter(Boolean));

const connectorLeadSchema = z
  .object({
    id: idLike.optional(),
    leadgen_id: idLike.optional(),
    lead_id: idLike.optional(),
    created_time: z.union([z.string(), z.number()]).optional(),
    platform: z.string().max(40).optional(),
    is_organic: z.union([z.boolean(), z.string()]).optional(),
    page_id: optionalText,
    page_name: optionalText,
    form_id: optionalText,
    form_name: optionalText,
    ad_id: optionalText,
    ad_name: optionalText,
    adset_id: optionalText,
    adset_name: optionalText,
    campaign_id: optionalText,
    campaign_name: optionalText,
    // Graph API shape: [{ name, values: [...] }]
    field_data: z
      .array(
        z.object({
          name: z.string().min(1).max(MAX_QUESTION_LENGTH),
          values: fieldValue.optional(),
          value: fieldValue.optional(),
        })
      )
      .max(MAX_FIELDS)
      .optional(),
    // Flat shape that connectors often produce when fields are mapped one by one: { full_name: "...", ... }
    fields: z.record(z.string().min(1).max(MAX_QUESTION_LENGTH), fieldValue).optional(),
  })
  .refine((b) => !!(b.id || b.leadgen_id || b.lead_id), { message: 'Lead id is required (id, leadgen_id or lead_id)', path: ['id'] });

type ConnectorLeadBody = z.infer<typeof connectorLeadSchema>;

function normalizePlatform(raw?: string): string | undefined {
  const p = (raw || '').trim().toLowerCase();
  if (p === 'ig' || p === 'instagram') return 'ig';
  if (p === 'fb' || p === 'facebook') return 'fb';
  return undefined; // unknown -> processed as Facebook, like a Graph API lead without platform
}

function normalizeCreatedTime(raw?: string | number): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  const n = typeof raw === 'number' ? raw : /^\d+$/.test(raw) ? Number(raw) : NaN;
  const date = Number.isFinite(n) ? new Date(n < 1e12 ? n * 1000 : n) : new Date(String(raw));
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function toConnectorLeadDetails(body: ConnectorLeadBody): ConnectorLeadDetails {
  const fieldData: ConnectorLeadDetails['field_data'] = [];
  for (const f of body.field_data || []) {
    // Unanswered questions are kept (empty values) so the stored form is complete.
    fieldData.push({ name: f.name, values: f.values?.length ? f.values : f.value ?? [] });
  }
  for (const [name, values] of Object.entries(body.fields || {})) {
    const existing = fieldData.find((f) => f.name === name);
    if (!existing) fieldData.push({ name, values });
    else if (!existing.values.length) existing.values = values;
  }

  const isOrganic = typeof body.is_organic === 'string' ? body.is_organic.toLowerCase() === 'true' : body.is_organic;

  return {
    id: (body.id || body.leadgen_id || body.lead_id) as string,
    created_time: normalizeCreatedTime(body.created_time),
    platform: normalizePlatform(body.platform),
    is_organic: isOrganic,
    page_id: body.page_id || undefined,
    page_name: body.page_name || undefined,
    form_id: body.form_id || undefined,
    form_name: body.form_name || undefined,
    ad_id: body.ad_id || undefined,
    ad_name: body.ad_name || undefined,
    adset_id: body.adset_id || undefined,
    adset_name: body.adset_name || undefined,
    campaign_id: body.campaign_id || undefined,
    campaign_name: body.campaign_name || undefined,
    field_data: fieldData,
  };
}

export async function receiveConnectorLeadController(req: Request, res: Response): Promise<void> {
  const expected = configuredSecret();
  if (!expected) {
    res.status(503).json({ success: false, message: 'Lead Ads connector endpoint is not configured' });
    return;
  }
  if (!secretMatches(presentedSecret(req), expected)) {
    res.status(401).json({ success: false, message: 'Invalid or missing connector secret' });
    return;
  }

  const parsed = connectorLeadSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      message: 'Invalid lead payload',
      errors: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
    return;
  }

  const details = toConnectorLeadDetails(parsed.data);
  if (!details.field_data.some((f) => f.values.length > 0)) {
    res.status(400).json({ success: false, message: 'Lead has no form answers (field_data or fields)' });
    return;
  }

  try {
    const { recordId, alreadyQueued } = await enqueueConnectorLeadEvent(details);
    // Acknowledge once the lead is durably queued; processing failures are retried by the existing sweeper.
    res.status(202).json({ success: true, status: alreadyQueued ? 'already_received' : 'queued', recordId });
    if (!alreadyQueued) {
      processMetaLeadRecord(recordId).catch((err) => {
        console.warn('[Lead Ads Connector] Processing warning:', err?.message || err);
      });
    }
  } catch (err: any) {
    console.error('[Lead Ads Connector] Enqueue failed:', err?.message || err);
    res.status(500).json({ success: false, message: 'Failed to queue lead' });
  }
}
