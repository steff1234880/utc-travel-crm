import { Request, Response } from 'express';
import { BackfillValidationError, runMetaLeadBackfill } from '../services/metaLeadBackfillService';

/**
 * POST /api/meta/leads/backfill  (admin only)
 *
 * Body:
 *   since, until   ISO 8601 date-times (required; at most 90 days back, until not in the future)
 *   phones         optional string[]: only import leads with these phones (matched on the last 10 digits)
 *   formIds        optional string[]: only scan these lead forms
 *   pageId         optional: Facebook Page ID (defaults to the connected Page)
 *   dryRun         optional boolean, default true. Must be exactly false to import.
 *   includeExistingCustomers  optional boolean, default false
 */
export async function runMetaLeadBackfillController(req: Request, res: Response): Promise<void> {
  const body = req.body || {};
  const asStringArray = (v: unknown): string[] | undefined =>
    Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : undefined;

  try {
    if (!body.since || !body.until) {
      res.status(400).json({ success: false, message: 'since and until are required (ISO 8601 dates)' });
      return;
    }
    const report = await runMetaLeadBackfill({
      since: new Date(body.since),
      until: new Date(body.until),
      phones: asStringArray(body.phones),
      formIds: asStringArray(body.formIds),
      pageId: body.pageId ? String(body.pageId) : undefined,
      dryRun: body.dryRun !== false,
      includeExistingCustomers: body.includeExistingCustomers === true,
    });
    console.log(`[Meta Lead Backfill] run by user ${(req as any).user?.id || 'unknown'} (dryRun=${report.dryRun})`);
    res.json({ success: true, data: report });
  } catch (err: any) {
    if (err instanceof BackfillValidationError) {
      res.status(400).json({ success: false, message: err.message });
      return;
    }
    console.error('[Meta Lead Backfill] failed:', err?.message || err);
    res.status(502).json({ success: false, message: err?.message || 'Lead Ads backfill failed' });
  }
}
