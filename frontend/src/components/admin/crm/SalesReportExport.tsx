import { useState } from 'react';
import { FileDown, Loader2, X, CalendarRange } from 'lucide-react';
import api from '../../../services/api';

type Preset = 'today' | 'week' | 'month' | 'custom';

/** Today's calendar date in IST (the report's timezone), as YYYY-MM-DD. */
function istToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function shiftDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function presetRange(preset: Exclude<Preset, 'custom'>, today = istToday()): { from: string; to: string } {
  if (preset === 'today') return { from: today, to: today };
  if (preset === 'week') {
    const dow = new Date(`${today}T12:00:00Z`).getUTCDay(); // 0 = Sunday
    return { from: shiftDays(today, -((dow + 6) % 7)), to: today }; // week starts Monday
  }
  return { from: `${today.slice(0, 8)}01`, to: today };
}

async function readBlobError(err: any): Promise<string> {
  const data = err?.response?.data;
  if (data instanceof Blob) {
    try {
      const parsed = JSON.parse(await data.text());
      if (parsed?.message || parsed?.error) return parsed.message || parsed.error;
    } catch {
      /* not JSON */
    }
  }
  if (err?.response?.status === 403) return 'You do not have permission to export the sales report.';
  if (err?.response?.status === 401) return 'Your session has expired. Please log in again.';
  return data?.message || 'Failed to generate the sales report. Please try again.';
}

const PRESETS: Array<{ key: Preset; label: string }> = [
  { key: 'today', label: 'Today' },
  { key: 'week', label: 'This Week' },
  { key: 'month', label: 'This Month' },
  { key: 'custom', label: 'Custom Range' },
];

const SalesReportExport = () => {
  const [open, setOpen] = useState(false);
  const [preset, setPreset] = useState<Preset>('month');
  const initial = presetRange('month');
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const today = istToday();

  const choosePreset = (p: Preset) => {
    setPreset(p);
    setError('');
    if (p !== 'custom') {
      const r = presetRange(p);
      setFrom(r.from);
      setTo(r.to);
    }
  };

  const validationError = !from || !to ? 'Select both From and To dates.' : from > to ? 'From Date must be on or before To Date.' : '';

  const generate = async () => {
    if (validationError) {
      setError(validationError);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await api.get('/crm/sales/report/pdf', {
        params: { from, to },
        responseType: 'blob',
        timeout: 5 * 60 * 1000,
      });
      const blob = new Blob([res.data], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `UTC-Sales-Report_${from}_to_${to}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      setOpen(false);
    } catch (err) {
      setError(await readBlobError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="flex items-center gap-2 px-4 py-2.5 bg-[#8b182b] text-white rounded-xl hover:bg-[#741425] text-xs font-bold shadow-sm transition-colors self-start sm:self-auto"
      >
        <FileDown className="w-4 h-4" />
        <span>Download Sales Report PDF</span>
      </button>

      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => !busy && setOpen(false)}>
          <div className="w-full max-w-md rounded-2xl bg-white shadow-xl" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="sales-report-title">
            <div className="flex items-center justify-between border-b border-gray-100 px-6 py-4">
              <div className="flex items-center gap-2">
                <CalendarRange className="w-5 h-5 text-[#8b182b]" />
                <h2 id="sales-report-title" className="text-lg font-bold text-gray-900">Sales Report</h2>
              </div>
              <button onClick={() => setOpen(false)} disabled={busy} className="p-1 text-gray-400 hover:text-gray-600 disabled:opacity-50" aria-label="Close">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-5 px-6 py-5">
              <div>
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-500">Period</p>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {PRESETS.map((p) => (
                    <button
                      key={p.key}
                      type="button"
                      onClick={() => choosePreset(p.key)}
                      className={`rounded-lg border px-2 py-2 text-xs font-semibold transition-colors ${
                        preset === p.key ? 'border-[#8b182b] bg-[#8b182b]/5 text-[#8b182b]' : 'border-gray-200 text-gray-600 hover:bg-gray-50'
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <label className="block">
                  <span className="mb-1 block text-xs font-semibold text-gray-600">From Date</span>
                  <input
                    type="date"
                    value={from}
                    max={today}
                    onChange={(e) => { setFrom(e.target.value); setPreset('custom'); setError(''); }}
                    className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm focus:border-[#8b182b] focus:outline-none"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs font-semibold text-gray-600">To Date</span>
                  <input
                    type="date"
                    value={to}
                    min={from || undefined}
                    onChange={(e) => { setTo(e.target.value); setPreset('custom'); setError(''); }}
                    className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm focus:border-[#8b182b] focus:outline-none"
                  />
                </label>
              </div>

              <p className="text-xs text-gray-500">
                Includes all enquiries, leads, bookings and payments in the selected dates (IST). Data is limited to what your role is allowed to see.
              </p>

              {(error || validationError) && (
                <div className="rounded-lg border border-red-100 bg-red-50 px-3 py-2 text-xs text-red-700">{error || validationError}</div>
              )}
            </div>

            <div className="flex justify-end gap-2 border-t border-gray-100 px-6 py-4">
              <button onClick={() => setOpen(false)} disabled={busy} className="rounded-lg px-4 py-2 text-sm font-semibold text-gray-600 hover:bg-gray-50 disabled:opacity-50">
                Cancel
              </button>
              <button
                onClick={generate}
                disabled={busy || !!validationError}
                className="flex items-center gap-2 rounded-lg bg-[#8b182b] px-4 py-2 text-sm font-semibold text-white hover:bg-[#741425] disabled:opacity-60"
              >
                {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileDown className="w-4 h-4" />}
                {busy ? 'Generating...' : 'Generate Report'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

export default SalesReportExport;
