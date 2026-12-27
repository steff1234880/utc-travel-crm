import SalesReportExport from '../../../components/admin/crm/SalesReportExport';
import CampaignSalesReport, { canViewCampaignReport } from '../../../components/admin/crm/CampaignSalesReport';
import { useAuth } from '../../../context/AuthContext';

const SalesReport = () => {
  const { user } = useAuth();
  return (
    <div className="p-4 sm:p-8 w-full min-w-0 max-w-7xl mx-auto space-y-6">
      <div>
        <h1 className="text-3xl font-bold text-gray-900">Sales Report</h1>
        <p className="text-sm text-gray-500 mt-1">
          Date-wise sales report with totals, sales executive and manager performance, bookings, payments and conversions.
        </p>
      </div>
      {canViewCampaignReport(user?.roleName) && <CampaignSalesReport />}
      <SalesReportExport />
    </div>
  );
};

export default SalesReport;
