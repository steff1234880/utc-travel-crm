/** Renders a CampaignSalesReport as an Excel workbook (.xlsx). */
import ExcelJS from 'exceljs';
import { REPORT_TIME_ZONE } from './salesReportService';
import {
  CampaignReportRow, CampaignSalesReport, MIXED_CURRENCY_NOTE, NOT_AVAILABLE, REPORT_NOTES,
  conversionText, noBookingText, paymentLines,
} from './campaignSalesReportService';

const BRAND = 'FF8B182B';
const GOLD_TINT = 'FFF6EFE3';
const RULE = 'FFE7E1D6';
const MONEY = '#,##0.00';
const INT = '#,##0';
const PERCENT = '0.0"%"';
const DATE = 'dd mmm yyyy';
const CUSTOMER_SHEET = 'Customer Details';

/**
 * Customer and campaign text is untrusted: a value starting with = + - @ (or a control character) could run as a
 * formula once the sheet is saved as CSV or pasted elsewhere, so it is prefixed with an apostrophe. Plain phone
 * numbers such as +91 90000 00000 are left readable.
 */
export function excelSafe(value: unknown): string {
  const text = String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '') // not allowed in the file format
    .slice(0, 32000); // Excel's limit is 32,767 characters per cell
  if (/^\+?\d[\d ()-]*$/.test(text)) return text;
  return /^\s*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]|^[\t\r\n]/.test(text) ? `'${text}` : text;
}

/** Excel dates have no time zone: store the IST calendar date. */
function istDate(d: Date): Date {
  const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: REPORT_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  return new Date(`${ymd}T00:00:00Z`);
}

type Cell = string | number | Date | null;
interface Column<T> { header: string; width: number; format?: string; value: (row: T) => Cell; total?: Cell }

const text = (v: string | null | undefined) => excelSafe(v || NOT_AVAILABLE);

function styleHeader(row: ExcelJS.Row) {
  row.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BRAND } };
    cell.alignment = { vertical: 'middle', wrapText: true };
  });
  row.height = 32;
}

function addTable<T>(book: ExcelJS.Workbook, name: string, columns: Column<T>[], rows: T[], frozenColumns = 1) {
  const sheet = book.addWorksheet(name, {
    views: [{ state: 'frozen', ySplit: 1, xSplit: frozenColumns }],
    pageSetup: { orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '1:1' },
  });
  sheet.columns = columns.map((c) => ({
    width: c.width,
    style: { numFmt: c.format, alignment: { vertical: 'top', wrapText: true, horizontal: c.format && c.format !== DATE ? 'right' : 'left' } },
  }));
  sheet.addRow(columns.map((c) => c.header));
  styleHeader(sheet.getRow(1));
  for (const row of rows) sheet.addRow(columns.map((c) => c.value(row)));
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: rows.length + 1, column: columns.length } };
  if (rows.length) {
    const total = sheet.addRow(columns.map((c) => c.total ?? null));
    total.eachCell({ includeEmpty: true }, (cell) => {
      cell.font = { bold: true, color: { argb: BRAND } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: GOLD_TINT } };
      cell.border = { top: { style: 'thin', color: { argb: BRAND } } };
    });
  }
  return sheet;
}

export async function renderCampaignSalesReportExcel(report: CampaignSalesReport, meta: { preparedBy: string }): Promise<Buffer> {
  const t = report.totals;
  const unit = report.currency === 'MIXED' ? '' : ` (${report.currency})`;
  const book = new ExcelJS.Workbook();
  book.creator = 'UTC Travel CRM';
  book.created = report.generatedAt;

  // ---- One line per record. First sheet, so the file opens on the customers.
  const details: Column<CampaignReportRow>[] = [
    { header: 'Enquiry / Lead Reference', width: 25, value: (r) => text(r.reference), total: 'Total (excluding cancelled)' },
    { header: 'Enquiry Date', width: 13, format: DATE, value: (r) => istDate(r.enquiryDate) },
    { header: 'Customer Name', width: 24, value: (r) => text(r.customerName) },
    { header: 'Phone Number', width: 18, value: (r) => text(r.phone) },
    { header: 'Campaign Name', width: 30, value: (r) => text(r.campaign) },
    { header: 'Lead Source', width: 20, value: (r) => text(r.leadSource) },
    { header: 'Sales Executive', width: 21, value: (r) => text(r.executive) },
    { header: 'Sales Manager', width: 21, value: (r) => text(r.manager) },
    { header: 'Lead Status', width: 16, value: (r) => text(r.leadStatus) },
    { header: 'Conversion Status', width: 15, value: conversionText },
    { header: 'Booking Details', width: 26, value: (r) => (r.booking ? excelSafe(r.booking.ref) : excelSafe(noBookingText(r))) },
    { header: 'Booking Status', width: 13, value: (r) => (r.booking ? (r.booking.cancelled ? 'Cancelled' : 'Confirmed') : null) },
    { header: 'Booking Date', width: 13, format: DATE, value: (r) => (r.booking ? istDate(r.booking.date) : null) },
    { header: 'Quotation Number', width: 20, value: (r) => (r.booking ? excelSafe(r.booking.quotationNumber) : null) },
    { header: 'Destination / Package', width: 26, value: (r) => text(r.destination) },
    { header: 'Travel Date', width: 16, value: (r) => (r.booking ? text(r.booking.travelDate) : null) },
    { header: 'Currency', width: 10, value: (r) => (r.booking ? excelSafe(r.booking.currency) : null) },
    { header: 'Booking Amount', width: 17, format: MONEY, value: (r) => r.bookingAmount, total: t.salesValue },
    { header: 'Amount Collected', width: 17, format: MONEY, value: (r) => r.collected, total: t.collected },
    { header: 'Amount Pending', width: 17, format: MONEY, value: (r) => r.balance, total: t.pending },
    { header: 'Payment Details', width: 46, value: (r) => excelSafe(paymentLines(r).join('\n')) },
    { header: 'Payment Status', width: 18, value: (r) => text(r.paymentStatus) },
  ];
  addTable(book, CUSTOMER_SHEET, details, report.rows);

  // ---- Summary
  const summary = book.addWorksheet('Summary', { pageSetup: { orientation: 'portrait', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
  summary.columns = [{ width: 36 }, { width: 60 }];
  summary.addRow(['UTC Travel - Campaign Sales Report']).font = { bold: true, size: 16, color: { argb: BRAND } };
  summary.addRow([]);
  const section = (title: string) => {
    const row = summary.addRow([title, '']);
    styleHeader(row);
    row.height = 20;
  };
  const line = (label: string, value: Cell, format?: string) => {
    const row = summary.addRow([label, value]);
    row.getCell(1).font = { bold: true };
    row.getCell(2).alignment = { horizontal: 'left', vertical: 'top', wrapText: true };
    if (format) row.getCell(2).numFmt = format;
    row.eachCell((cell) => { cell.border = { bottom: { style: 'hair', color: { argb: RULE } } }; });
  };
  section('Report filters');
  line('Campaign', excelSafe(report.campaignLabel));
  line('From date', new Date(`${report.range.from}T00:00:00Z`), DATE);
  line('To date', new Date(`${report.range.to}T00:00:00Z`), DATE);
  line('Generated on', `${report.generatedAt.toLocaleString('en-IN', { timeZone: REPORT_TIME_ZONE, dateStyle: 'medium', timeStyle: 'short' })} IST`);
  line('Prepared by', excelSafe(meta.preparedBy));
  summary.addRow([]);
  section('Totals');
  line('Enquiries received', t.enquiries, INT);
  line('Leads received', t.leads, INT);
  line('Leads converted', t.converted, INT);
  line('Conversion rate', t.conversionRate, PERCENT);
  line('Confirmed bookings', t.bookings, INT);
  line('Cancelled bookings', t.cancelledBookings, INT);
  line(`Total sales value${unit}`, t.salesValue, MONEY);
  line(`Payments collected${unit}`, t.collected, MONEY);
  line(`Payments pending${unit}`, t.pending, MONEY);
  line(`Cancelled booking value${unit}`, t.cancelledValue, MONEY);
  line(`Records in ${CUSTOMER_SHEET}`, report.rows.length, INT);
  summary.addRow([]);
  section('Notes');
  for (const note of [...(report.currency === 'MIXED' ? [MIXED_CURRENCY_NOTE] : []), ...REPORT_NOTES]) {
    const row = summary.addRow([note]);
    summary.mergeCells(row.number, 1, row.number, 2);
    row.getCell(1).alignment = { wrapText: true, vertical: 'top' };
    row.height = 32;
  }

  // ---- Campaign-wise and people-wise performance
  addTable(book, 'Campaign Summary', [
    { header: 'Campaign Name', width: 40, value: (r) => excelSafe(r.campaign), total: 'Total' },
    { header: 'Enquiries', width: 11, format: INT, value: (r) => r.enquiries, total: t.enquiries },
    { header: 'Leads', width: 11, format: INT, value: (r) => r.leads, total: t.leads },
    { header: 'Converted', width: 11, format: INT, value: (r) => r.converted, total: t.converted },
    { header: 'Conversion Rate', width: 12, format: PERCENT, value: (r) => r.conversionRate, total: t.conversionRate },
    { header: 'Confirmed Bookings', width: 12, format: INT, value: (r) => r.bookings, total: t.bookings },
    { header: 'Cancelled Bookings', width: 12, format: INT, value: (r) => r.cancelledBookings, total: t.cancelledBookings },
    { header: `Sales Value${unit}`, width: 18, format: MONEY, value: (r) => r.salesValue, total: t.salesValue },
    { header: `Collected${unit}`, width: 18, format: MONEY, value: (r) => r.collected, total: t.collected },
    { header: `Pending${unit}`, width: 18, format: MONEY, value: (r) => r.pending, total: t.pending },
  ], report.campaigns);

  const people = [
    ...report.executives.map((p) => ({ ...p, role: 'Sales Executive' })),
    ...report.managers.map((p) => ({ ...p, role: 'Sales Manager' })),
  ];
  // Executives and managers cover the same sales, so this sheet has one total for each group's figures
  addTable(book, 'Sales Performance', [
    { header: 'Grouped By', width: 17, value: (r) => r.role, total: 'Total (each group)' },
    { header: 'Name', width: 28, value: (r) => excelSafe(r.name) },
    { header: 'Employee ID', width: 15, value: (r) => excelSafe(r.code) || null },
    { header: 'Leads', width: 11, format: INT, value: (r) => r.leadsReceived, total: t.leads },
    { header: 'Converted', width: 11, format: INT, value: (r) => r.leadsConverted, total: t.converted },
    { header: 'Conversion Rate', width: 12, format: PERCENT, value: (r) => r.conversionRate, total: t.conversionRate },
    { header: 'Confirmed Bookings', width: 12, format: INT, value: (r) => r.bookings, total: t.bookings },
    { header: 'Cancelled Bookings', width: 12, format: INT, value: (r) => r.cancelledBookings, total: t.cancelledBookings },
    { header: `Sales Value${unit}`, width: 18, format: MONEY, value: (r) => r.salesValue, total: t.salesValue },
    { header: `Collected${unit}`, width: 18, format: MONEY, value: (r) => r.collected, total: t.collected },
    { header: `Pending${unit}`, width: 18, format: MONEY, value: (r) => r.pending, total: t.pending },
  ], people, 2);

  return Buffer.from(await book.xlsx.writeBuffer());
}
