import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { FileSpreadsheet, FileText, Loader2, Megaphone } from 'lucide-react';
import api from '../../../services/api';
import { PRESETS, Preset, istToday, presetRange, readBlobError } from './SalesReportExport';

/** Same roles as the backend check (requireFullReportAccess), which is what actually protects the data. */
export const canViewCampaignReport = (roleName?: string | null): boolean =>
  ['ADMIN', 'SUPER_ADMIN', 'SUPERADMIN', 'CEO', 'CEO_SUPER_ADMIN'].includes((roleName || '').toUpperCase().trim().replace(/[^A-Z]+/g, '_'));

interface CampaignRow {
  key: string;
  campaign: string;
  enquiries: number;
  leads: number;
  converted: number;
  conversionRate: number;
  bookings: number;
  cancelledBookings: number;
  salesValue: number;
  collected: number;
  pending: number;
}

interface ReportRow {
  campaign: string | null;
  reference: string | null;
  enquiryDate: string;
  customerName: string;
  phone: string | null;
  executive: string;
  manager: string | null;
  booking: { ref: string; date: string; cancelled: boolean } | null;
  bookedOutsidePeriod: { ref: string; date: string } | null;
  bookingAmount: number | null;
  collected: number | null;
  paymentStatus: string | null;
  converted: boolean;
}

interface CampaignReport {
  campaign: string;
  currency: string;
  availableCampaigns: Array<{ value: string; label: string }>;
  totals: Omit<CampaignRow, 'key' | 'campaign'>;
  campaigns: CampaignRow[];
  totalRows: number;
  rows: ReportRow[];
}

type Format = 'excel' | 'pdf';

const NA = 'Not available';
const int = (n: number) => n.toLocaleString('en-IN');
const amount = (n: number) => n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = (d: string) => new Date(d).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' });

const inputClass = 'w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm focus:border-[#8b182b] focus:outline-none';
const th = 'whitespace-nowrap px-3 py-2 text-left font-semibold';
const thNum = 'whitespace-nowrap px-3 py-2 text-right font-semibold';
const td = 'px-3 py-2 align-top';
const tdNum = 'whitespace-nowrap px-3 py-2 text-right align-top tabular-nums';

/** Campaign-wise sales report with Excel and PDF downloads (Admin / CEO / Super Admin). */
const CampaignSalesReport = () => {
  const [preset, setPreset] = useState<Preset>('month');
  const [range, setRange] = useState(() => presetRange('month'));
  const [campaign, setCampaign] = useState({ value: '', label: 'All Campaigns' });
  const [busy, setBusy] = useState<Format | null>(null);
  const [downloadError, setDownloadError] = useState('');

  const { from, to } = range;
  const rangeError = !from || !to ? 'Select both From and To dates.' : from > to ? 'From Date must be on or before To Date.' : '';
  // The page and both downloads send exactly these filters
  const params = { from, to, ...(campaign.value ? { campaign: campaign.value } : {}) };

  const { data: report, error, isFetching, isPlaceholderData } = useQuery<CampaignReport>({
    queryKey: ['campaign-sales-report', from, to, campaign.value],
    queryFn: async () => (await api.get('/crm/sales/report/campaigns', { params })).data.data,
    enabled: !rangeError,
    placeholderData: keepPreviousData,
    staleTime: 0,
    retry: false,
  });

  const changeRange = (next: { from: string; to: string }, p: Preset) => {
    setPreset(p);
    setRange(next);
    setDownloadError('');
  };

  const download = async (format: Format) => {
    setBusy(format);
    setDownloadError('');
    try {
      const res = await api.get(`/crm/sales/report/campaigns/${format}`, { params, responseType: 'blob', timeout: 5 * 60 * 1000 });
      const url = URL.createObjectURL(res.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = /filename="([^"]+)"/.exec(res.headers['content-disposition'] || '')?.[1] || `UTC-Sales-Report_${from}_to_${to}.${format === 'excel' ? 'xlsx' : 'pdf'}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (err) {
      setDownloadError(await readBlobError(err));
    } finally {
      setBusy(null);
    }
  };

  const loadError = error ? (error as any)?.response?.data?.message || 'Failed to load the campaign sales report. Please try again.' : '';
  const message = rangeError || downloadError || loadError;
  // Keep the chosen campaign selectable when the new period has no records for it
  const options = report?.availableCampaigns || [];
  const showSelected = campaign.value && !options.some((o) => o.value === campaign.value);
  const t = report?.totals;
  const unit = report && report.currency !== 'MIXED' ? ` (${report.currency})` : '';

  return (
    <div className="w-full rounded-2xl border border-gray-100 bg-white shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 px-6 py-4">
        <div className="flex items-center gap-2">
          <Megaphone className="h-5 w-5 text-[#8b182b]" />
          <h2 className="text-lg font-bold text-gray-900">Campaign Sales Report</h2>
          {isFetching && <Loader2 className="h-4 w-4 animate-spin text-gray-400" aria-label="Loading" />}
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => download('excel')}
            disabled={!!busy || !!rangeError}
            className="flex items-center gap-2 rounded-lg bg-emerald-700 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-800 disabled:opacity-60"
          >
            {busy === 'excel' ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileSpreadsheet className="h-4 w-4" />}
            Download Excel
          </button>
          <button
            type="button"
            onClick={() => download('pdf')}
            disabled={!!busy || !!rangeError}
            className="flex items-center gap-2 rounded-lg bg-[#8b182b] px-4 py-2 text-sm font-semibold text-white hover:bg-[#741425] disabled:opacity-60"
          >
            {busy === 'pdf' ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileText className="h-4 w-4" />}
            Download PDF
          </button>
        </div>
      </div>

      <div className="space-y-5 px-6 py-5">
        <div className="grid grid-cols-2 gap-2 sm:max-w-xl sm:grid-cols-4">
          {PRESETS.map((p) => (
            <button
              key={p.key}
              type="button"
              aria-pressed={preset === p.key}
              onClick={() => changeRange(p.key === 'custom' ? range : presetRange(p.key), p.key)}
              className={`rounded-lg border px-2 py-2 text-xs font-semibold transition-colors ${
                preset === p.key ? 'border-[#8b182b] bg-[#8b182b]/5 text-[#8b182b]' : 'border-gray-200 text-gray-600 hover:bg-gray-50'
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>

        <div className="grid gap-3 sm:grid-cols-[2fr_1fr_1fr]">
          <label className="block min-w-0">
            <span className="mb-1 block text-xs font-semibold text-gray-600">Campaign</span>
            <select
              value={campaign.value}
              onChange={(e) => {
                setCampaign({ value: e.target.value, label: e.target.selectedOptions[0].text });
                setDownloadError('');
              }}
              className={inputClass}
            >
              <option value="">All Campaigns</option>
              {showSelected && <option value={campaign.value}>{campaign.label}</option>}
              {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-semibold text-gray-600">From Date</span>
            <input type="date" value={from} max={istToday()} onChange={(e) => changeRange({ from: e.target.value, to }, 'custom')} className={inputClass} />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-semibold text-gray-600">To Date</span>
            <input type="date" value={to} min={from || undefined} onChange={(e) => changeRange({ from, to: e.target.value }, 'custom')} className={inputClass} />
          </label>
        </div>

        {message && <div role="alert" className="rounded-lg border border-red-100 bg-red-50 px-3 py-2 text-xs text-red-700">{message}</div>}

        {!report && isFetching && <p className="py-6 text-center text-sm text-gray-500">Loading report...</p>}

        {report && t && !rangeError && !loadError && (
          <div className={`space-y-6 ${isPlaceholderData ? 'opacity-50' : ''}`}>
            <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              {([
                ['Enquiries', int(t.enquiries)],
                ['Leads', int(t.leads)],
                ['Converted', `${int(t.converted)} (${t.conversionRate.toFixed(1)}%)`],
                ['Confirmed bookings', int(t.bookings)],
                [`Sales value${unit}`, amount(t.salesValue)],
                [`Collected${unit}`, amount(t.collected)],
                [`Pending${unit}`, amount(t.pending)],
                ['Cancelled bookings', int(t.cancelledBookings)],
              ] as const).map(([label, value]) => (
                <div key={label} className="rounded-xl border border-gray-100 bg-gray-50 px-4 py-3">
                  <dt className="text-xs font-semibold text-gray-500">{label}</dt>
                  <dd className="mt-1 text-lg font-bold tabular-nums text-gray-900">{value}</dd>
                </div>
              ))}
            </dl>

            {report.currency === 'MIXED' && (
              <p className="text-xs text-amber-700">Bookings in this report use more than one currency. Totals add the amounts without converting them.</p>
            )}

            {report.totalRows === 0 ? (
              <p className="py-6 text-center text-sm text-gray-500">No records for this campaign and period.</p>
            ) : (
              <>
                <section>
                  <h3 className="mb-2 text-sm font-bold text-gray-900">Campaign summary</h3>
                  <div className="overflow-x-auto rounded-lg border border-gray-100">
                    <table className="w-full text-xs text-gray-700">
                      <thead className="bg-gray-50 text-gray-500">
                        <tr>
                          <th className={th}>Campaign</th>
                          <th className={thNum}>Enquiries</th>
                          <th className={thNum}>Leads</th>
                          <th className={thNum}>Converted</th>
                          <th className={thNum}>Conv. %</th>
                          <th className={thNum}>Bookings</th>
                          <th className={thNum}>Sales value{unit}</th>
                          <th className={thNum}>Collected{unit}</th>
                          <th className={thNum}>Pending{unit}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100">
                        {report.campaigns.map((c) => (
                          <tr key={c.key}>
                            <td className={`${td} font-semibold text-gray-900`}>{c.campaign}</td>
                            <td className={tdNum}>{int(c.enquiries)}</td>
                            <td className={tdNum}>{int(c.leads)}</td>
                            <td className={tdNum}>{int(c.converted)}</td>
                            <td className={tdNum}>{c.conversionRate.toFixed(1)}%</td>
                            <td className={tdNum}>{int(c.bookings)}</td>
                            <td className={tdNum}>{amount(c.salesValue)}</td>
                            <td className={tdNum}>{amount(c.collected)}</td>
                            <td className={tdNum}>{amount(c.pending)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>

                <section>
                  <h3 className="text-sm font-bold text-gray-900">Sales details</h3>
                  <p className="mb-2 text-xs text-gray-500">
                    {report.rows.length < report.totalRows
                      ? `Showing the first ${int(report.rows.length)} of ${int(report.totalRows)} records. Downloads include all of them.`
                      : `${int(report.totalRows)} record(s). Downloads also list each payment.`}
                  </p>
                  <div className="overflow-x-auto rounded-lg border border-gray-100">
                    <table className="w-full text-xs text-gray-700">
                      <thead className="bg-gray-50 text-gray-500">
                        <tr>
                          <th className={th}>Reference</th>
                          <th className={th}>Enquiry date</th>
                          <th className={th}>Customer</th>
                          <th className={th}>Campaign</th>
                          <th className={th}>Executive / Manager</th>
                          <th className={th}>Booking</th>
                          <th className={thNum}>Amount</th>
                          <th className={thNum}>Collected</th>
                          <th className={th}>Payment</th>
                          <th className={th}>Conversion</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100">
                        {report.rows.map((r, i) => (
                          <tr key={`${r.reference}-${r.booking?.ref}-${i}`}>
                            <td className={`${td} whitespace-nowrap font-semibold text-gray-900`}>{r.reference || NA}</td>
                            <td className={`${td} whitespace-nowrap`}>{day(r.enquiryDate)}</td>
                            <td className={td}>{r.customerName || NA}<div className="whitespace-nowrap text-gray-500">{r.phone || NA}</div></td>
                            <td className={td}>{r.campaign || NA}</td>
                            <td className={td}>{r.executive}<div className="text-gray-500">{r.manager || NA}</div></td>
                            <td className={td}>
                              {r.booking ? (
                                <>{r.booking.ref}<div className="whitespace-nowrap text-gray-500">{day(r.booking.date)}{r.booking.cancelled ? ', cancelled' : ''}</div></>
                              ) : r.bookedOutsidePeriod ? (
                                <>{r.bookedOutsidePeriod.ref}<div className="text-gray-500">Outside this period ({day(r.bookedOutsidePeriod.date)})</div></>
                              ) : 'No booking'}
                            </td>
                            <td className={tdNum}>{r.bookingAmount === null ? NA : amount(r.bookingAmount)}</td>
                            <td className={tdNum}>{r.collected === null ? NA : amount(r.collected)}</td>
                            <td className={td}>{r.paymentStatus || NA}</td>
                            <td className={`${td} whitespace-nowrap`}>{r.converted ? 'Converted' : 'Not converted'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default CampaignSalesReport;
