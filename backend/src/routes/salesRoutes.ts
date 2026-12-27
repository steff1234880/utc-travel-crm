import { Router } from 'express';
import { getSalesDashboardMetrics, getSalesPipeline, getBookingPreparations, getBookingPreparationById } from '../controllers/salesController';
import { authenticate, authorizeRole } from '../middleware/authMiddleware';
import { getSalesReportSummary, downloadSalesReportPdf } from '../controllers/salesReportController';
import {
  downloadCampaignSalesReportExcel, downloadCampaignSalesReportPdf, getCampaignSalesReport, requireFullReportAccess,
} from '../controllers/campaignSalesReportController';

const router = Router();

router.get('/dashboard', authenticate, authorizeRole(['ADMIN', 'SUPER_ADMIN', 'Sales Manager', 'Sales Executive']), getSalesDashboardMetrics);
router.get('/pipeline', authenticate, authorizeRole(['ADMIN', 'SUPER_ADMIN', 'Sales Manager', 'Sales Executive']), getSalesPipeline);
// Date-wise sales report (same roles as the Sales dashboard; data is scoped per role inside the report)
router.get('/report', authenticate, authorizeRole(['ADMIN', 'SUPER_ADMIN', 'Sales Manager', 'Sales Executive']), getSalesReportSummary);
router.get('/report/pdf', authenticate, authorizeRole(['ADMIN', 'SUPER_ADMIN', 'Sales Manager', 'Sales Executive']), downloadSalesReportPdf);
// Campaign sales reports: Admin / CEO / Super Admin only
router.get('/report/campaigns', authenticate, requireFullReportAccess, getCampaignSalesReport);
router.get('/report/campaigns/excel', authenticate, requireFullReportAccess, downloadCampaignSalesReportExcel);
router.get('/report/campaigns/pdf', authenticate, requireFullReportAccess, downloadCampaignSalesReportPdf);
router.get('/bookings/preparations', authenticate, getBookingPreparations);
router.get('/bookings/preparations/:id', authenticate, getBookingPreparationById);

export default router;

