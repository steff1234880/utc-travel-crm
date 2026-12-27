import { NextFunction, Request, Response } from 'express';
import prisma from '../utils/prisma';
import { logAudit } from '../utils/auditLogger';
import { parseReportRange } from '../services/salesReportService';
import { CampaignSalesReport, buildCampaignSalesReport, parseCampaignFilter } from '../services/campaignSalesReportService';
import { renderCampaignSalesReportExcel } from '../services/campaignSalesReportExcel';
import { renderCampaignSalesReportPdf } from '../services/campaignSalesReportPdf';

/** Records shown on the page; the downloads always contain all of them. */
const PREVIEW_ROWS = 50;
const FULL_REPORT_ROLES = new Set(['ADMIN', 'SUPER_ADMIN', 'SUPERADMIN', 'CEO', 'CEO_SUPER_ADMIN']);

/** Campaign sales reports hold the whole team's customers and payments: Admin, CEO and Super Admin only. */
export const requireFullReportAccess = (req: Request, res: Response, next: NextFunction): void => {
  const role = (req.user?.roleName || '').toUpperCase().trim().replace(/[^A-Z]+/g, '_');
  if (FULL_REPORT_ROLES.has(role)) return next();
  res.status(403).json({ success: false, message: 'Campaign sales reports are available to Admin, CEO and Super Admin only.' });
};

/** The one place where the page, Excel and PDF requests become a report. Returns null when it already sent a 400. */
async function loadReport(req: Request, res: Response): Promise<CampaignSalesReport | null> {
  const range = parseReportRange(req.query.from, req.query.to);
  const campaign = parseCampaignFilter(req.query.campaign);
  if (!range.ok || !campaign.ok) {
    res.status(400).json({ success: false, message: !range.ok ? range.error : !campaign.ok ? campaign.error : '' });
    return null;
  }
  return buildCampaignSalesReport(range.range, campaign.filter);
}

/** GET /api/crm/sales/report/campaigns?from=YYYY-MM-DD&to=YYYY-MM-DD&campaign=<name> (no campaign = all) */
export const getCampaignSalesReport = async (req: Request, res: Response) => {
  try {
    const report = await loadReport(req, res);
    if (!report) return;
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      data: {
        range: { from: report.range.from, to: report.range.to },
        campaign: report.campaignLabel,
        currency: report.currency,
        availableCampaigns: report.availableCampaigns,
        totals: report.totals,
        campaigns: report.campaigns,
        executives: report.executives,
        managers: report.managers,
        totalRows: report.rows.length,
        rows: report.rows.slice(0, PREVIEW_ROWS),
      },
    });
  } catch (error: any) {
    console.error('[Campaign Sales Report] summary failed:', error?.message || error);
    res.status(500).json({ success: false, message: 'Failed to generate the campaign sales report' });
  }
};

const FORMATS = {
  xlsx: { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', render: renderCampaignSalesReportExcel, action: 'CAMPAIGN_REPORT_EXCEL_EXPORT' },
  pdf: { type: 'application/pdf', render: renderCampaignSalesReportPdf, action: 'CAMPAIGN_REPORT_PDF_EXPORT' },
} as const;

const download = (format: keyof typeof FORMATS) => async (req: Request, res: Response) => {
  try {
    const report = await loadReport(req, res);
    if (!report) return;

    const user = req.user!;
    const emp = await prisma.employee.findUnique({ where: { userId: user.userId }, select: { firstName: true, lastName: true } });
    const preparedBy = `${emp ? `${emp.firstName} ${emp.lastName}`.trim() : user.email} (${user.roleName})`;

    const { type, render, action } = FORMATS[format];
    const file = await render(report, { preparedBy });
    const slug = report.campaignLabel.normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'Campaign';
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Disposition', `attachment; filename="UTC-Sales-Report_${slug}_${report.range.from}_to_${report.range.to}.${format}"`);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    res.setHeader('Cache-Control', 'no-store');
    res.send(file);

    logAudit({
      req,
      action,
      module: 'Sales CRM',
      newValue: { from: report.range.from, to: report.range.to, campaign: report.campaignLabel, records: report.rows.length },
    }).catch(() => {});
  } catch (error: any) {
    console.error(`[Campaign Sales Report] ${format} failed:`, error?.message || error);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Failed to generate the campaign sales report' });
  }
};

/** GET /api/crm/sales/report/campaigns/excel - same query parameters as the page */
export const downloadCampaignSalesReportExcel = download('xlsx');
/** GET /api/crm/sales/report/campaigns/pdf - same query parameters as the page */
export const downloadCampaignSalesReportPdf = download('pdf');
