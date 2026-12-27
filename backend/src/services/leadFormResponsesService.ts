import prisma from '../utils/prisma';
import { CONNECTOR_LEADGEN_TYPE } from './metaLeadAdsService';

/** One question of a Facebook / Instagram Instant Form with the customer's answer(s), exactly as received. */
export interface LeadFormResponse {
  question: string;
  answers: string[];
}

/**
 * Original form answers held by a META_LEADGEN queue row, in form order. Nothing is matched by question name,
 * so custom and future questions are included.
 *
 * Only trusted data is read: `connector_details` counts solely on rows created by the authenticated connector
 * endpoint (a Meta webhook body could contain a key with that name), and `graph_details` is written by the CRM
 * after fetching the lead from the Graph API.
 */
export function extractLeadFormResponses(row: { platform: string; type: string; rawPayload: unknown }): LeadFormResponse[] {
  if (row.platform !== 'META_LEADGEN') return [];
  const payload = (row.rawPayload || {}) as any;
  const details = row.type === CONNECTOR_LEADGEN_TYPE ? payload.connector_details : payload.graph_details;
  if (!Array.isArray(details?.field_data)) return [];

  const responses: LeadFormResponse[] = [];
  for (const field of details.field_data) {
    const question = String(field?.name ?? '').trim();
    if (!question) continue;
    const raw = Array.isArray(field.values) ? field.values : [field.value];
    const answers = raw
      .filter((v: unknown) => v !== null && v !== undefined)
      .map((v: unknown) => String(v).trim())
      .filter(Boolean);
    responses.push({ question, answers });
  }
  return responses;
}

/**
 * Read-only lookup of the original form answers for an enquiry. Uses the lead rows linked to the enquiry; if
 * those hold no answers (webhook leads imported before answers were stored), falls back to a connector copy of
 * the same Meta lead. Returns [] when the original answers were never stored.
 */
export async function getLeadFormResponses(
  linkedRows: Array<{ platform: string; type: string; externalId: string | null; rawPayload: unknown }>
): Promise<LeadFormResponse[]> {
  const leadRows = linkedRows.filter((r) => r.platform === 'META_LEADGEN');
  for (const row of leadRows) {
    const responses = extractLeadFormResponses(row);
    if (responses.length) return responses;
  }

  const connectorIds = leadRows
    .filter((r) => r.type !== CONNECTOR_LEADGEN_TYPE && r.externalId)
    .map((r) => `connector:${r.externalId}`);
  if (!connectorIds.length) return [];

  const copy = await prisma.metaMessage.findFirst({
    where: { platform: 'META_LEADGEN', type: CONNECTOR_LEADGEN_TYPE, externalId: { in: connectorIds } },
    select: { platform: true, type: true, rawPayload: true },
  });
  return copy ? extractLeadFormResponses(copy) : [];
}
