import { Request, Response } from 'express';
import prisma from '../utils/prisma';
import { logAudit } from '../utils/auditLogger';
import { getLeadAccessContext } from './leadController';
import { buildSalesReport, parseReportRange, resolveReportScope } from '../services/salesReportService';
import { renderSalesReportPdf } from '../services/salesReportPdf';

async function prepare(req: Request, res: Response) {
  const parsed = parseReportRange(req.query.from, req.query.to);
  if (!parsed.ok) {
    res.status(400).json({ success: false, message: parsed.error });
    return null;
  }
  const access = await getLeadAccessContext(req);
  const scope = resolveReportScope(access);
  return { range: parsed.range, scope };
}

/** GET /api/crm/sales/report?from=YYYY-MM-DD&to=YYYY-MM-DD - summary preview for the report panel */
export const getSalesReportSummary = async (req: Request, res: Response) => {
  try {
    const ctx = await prepare(req, res);
    if (!ctx) return;
    const report = await buildSalesReport(ctx.range, ctx.scope);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      data: {
        range: { from: report.range.from, to: report.range.to },
        scope: report.scope.description,
        currency: report.currency,
        generatedAt: report.generatedAt,
        summary: report.summary,
        executives: report.executives,
        managers: report.managers,
        sources: report.sources,
        counts: { bookings: report.bookings.length, leads: report.leads.length, conversions: report.conversions.length },
      },
    });
  } catch (error: any) {
    console.error('[Sales Report] summary failed:', error?.message || error);
    res.status(500).json({ success: false, message: 'Failed to generate the sales report' });
  }
};

/** GET /api/crm/sales/report/pdf?from=YYYY-MM-DD&to=YYYY-MM-DD - downloadable PDF */
export const downloadSalesReportPdf = async (req: Request, res: Response) => {
  try {
    const ctx = await prepare(req, res);
    if (!ctx) return;
    const report = await buildSalesReport(ctx.range, ctx.scope);

    let preparedBy = req.user?.email || 'CRM user';
    if (req.user?.userId) {
      const emp = await prisma.employee.findUnique({ where: { userId: req.user.userId }, select: { firstName: true, lastName: true } });
      if (emp) preparedBy = `${emp.firstName} ${emp.lastName}`.trim();
    }
    if (req.user?.roleName) preparedBy += ` (${req.user.roleName})`;

    const fileName = `UTC-Sales-Report_${report.range.from}_to_${report.range.to}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Cache-Control', 'no-store');

    await renderSalesReportPdf(report, res, { preparedBy });

    logAudit({
      req,
      action: 'SALES_REPORT_PDF_EXPORT',
      module: 'Sales CRM',
      newValue: {
        from: report.range.from,
        to: report.range.to,
        scope: report.scope.kind,
        bookings: report.bookings.length,
        leads: report.leads.length,
      },
    }).catch(() => {});
  } catch (error: any) {
    console.error('[Sales Report] PDF failed:', error?.message || error);
    if (!res.headersSent) {
      res.status(500).json({ success: false, message: 'Failed to generate the sales report PDF' });
    } else {
      res.destroy(error instanceof Error ? error : undefined);
    }
  }
};
