/** Renders a CampaignSalesReport as a branded PDF, in the same style as the existing Sales Report PDF. */
import PDFDocument from 'pdfkit';
import { PerformanceRow, REPORT_TIME_ZONE } from './salesReportService';
import {
  CampaignReportRow, CampaignSalesReport, CampaignSummaryRow, MIXED_CURRENCY_NOTE, NOT_AVAILABLE, REPORT_NOTES,
  conversionText, noBookingText, paymentLines,
} from './campaignSalesReportService';
import { pdfSafe } from './salesReportPdf';

const BRAND = '#8b182b';
const BRAND_DARK = '#5e0f1d';
const GOLD = '#b08d57';
const INK = '#1f2937';
const MUTED = '#6b7280';
const RULE = '#e7e1d6';
const ZEBRA = '#faf7f2';
const GOLD_TINT = '#f6efe3';
const MARGIN = 36;
const FOOTER_SPACE = 28;
/** Longer texts are shortened so that one record can never fill a page; the Excel file has them in full. */
const MAX_CELL_CHARS = 160;
const MAX_PAYMENT_LINES = 8;

interface Column<T> { header: string; width: number; align?: 'left' | 'right'; value: (row: T) => string; total?: string }

const num = (n: number) => n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const int = (n: number) => n.toLocaleString('en-IN');
const pct = (n: number) => `${n.toFixed(1)}%`;
const day = (d: Date) => d.toLocaleDateString('en-IN', { timeZone: REPORT_TIME_ZONE, day: '2-digit', month: 'short', year: 'numeric' });
const short = (v: string | null | undefined) => {
  const s = pdfSafe(v || NOT_AVAILABLE).replace(/\s*\n\s*/g, ' ');
  return s.length > MAX_CELL_CHARS ? `${s.slice(0, MAX_CELL_CHARS)}...` : s;
};

export function renderCampaignSalesReportPdf(report: CampaignSalesReport, meta: { preparedBy: string }): Promise<Buffer> {
  const t = report.totals;
  const mixed = report.currency === 'MIXED';
  const money = (n: number) => (mixed ? num(n) : `${report.currency} ${num(n)}`);
  const unit = mixed ? '' : ` (${report.currency})`;
  const rangeDay = (ymd: string) => day(new Date(`${ymd}T12:00:00+05:30`));
  const rangeLabel = report.range.from === report.range.to ? rangeDay(report.range.from) : `${rangeDay(report.range.from)} - ${rangeDay(report.range.to)}`;

  const doc = new PDFDocument({
    size: 'A4',
    layout: 'landscape',
    margins: { top: MARGIN, bottom: MARGIN + FOOTER_SPACE, left: MARGIN, right: MARGIN },
    bufferPages: true,
    info: { Title: `UTC Travel CRM - Campaign Sales Report (${report.range.from} to ${report.range.to})`, Author: 'UTC Travel CRM', Creator: 'UTC Travel CRM' },
  });
  const result = new Promise<Buffer>((resolve, reject) => {
    const parts: Buffer[] = [];
    doc.on('data', (p: Buffer) => parts.push(p));
    doc.on('end', () => resolve(Buffer.concat(parts)));
    doc.on('error', reject);
  });

  const left = MARGIN;
  const pageW = doc.page.width;
  const contentW = pageW - MARGIN * 2;
  const bottomLimit = doc.page.height - MARGIN - FOOTER_SPACE;

  /** Shorten to one line in the current font. */
  const fit = (value: string, width: number) => {
    let s = pdfSafe(value).replace(/\n/g, ' ').slice(0, 300);
    if (doc.widthOfString(s) <= width) return s;
    while (s.length > 1 && doc.widthOfString(`${s}...`) > width) s = s.slice(0, -1);
    return `${s.trimEnd()}...`;
  };

  doc.on('pageAdded', () => {
    doc.rect(0, 0, pageW, 4).fill(BRAND);
    doc.rect(0, 4, pageW, 1.2).fill(GOLD);
    doc.font('Times-Bold').fontSize(10).fillColor(BRAND).text('UTC TRAVEL', left, 14, { lineBreak: false });
    doc.font('Helvetica').fontSize(8).fillColor(MUTED);
    doc.text(fit(`Campaign Sales Report  |  ${rangeLabel}  |  ${report.campaignLabel}`, contentW - 120), left + 120, 16, { width: contentW - 120, align: 'right', lineBreak: false });
    doc.x = left;
    doc.y = 38;
  });

  const ensureSpace = (needed: number) => {
    if (doc.y + needed > bottomLimit) doc.addPage();
  };

  const sectionTitle = (title: string, subtitle?: string) => {
    ensureSpace(90);
    const y = doc.y + 10;
    doc.font('Times-Bold').fontSize(14).fillColor(BRAND);
    doc.text(fit(title, contentW), left, y, { lineBreak: false });
    doc.moveTo(left, y + 18).lineTo(left + 46, y + 18).lineWidth(1.5).strokeColor(GOLD).stroke();
    doc.y = y + 24;
    if (subtitle) {
      doc.font('Helvetica').fontSize(8).fillColor(MUTED).text(pdfSafe(subtitle), left, doc.y, { width: contentW });
      doc.y += 4;
    }
  };

  function table<T>(columns: Column<T>[], rows: T[], empty: string, fontSize = 7.4) {
    const weight = columns.reduce((s, c) => s + c.width, 0);
    const widths = columns.map((c) => (c.width / weight) * contentW);
    const pad = 4;
    const drawCells = (cells: string[], font: string, padY: number, color: string, background: string | null) => {
      doc.font(font).fontSize(fontSize);
      const h = Math.max(...cells.map((c, i) => doc.heightOfString(c, { width: widths[i] - pad * 2 }))) + padY * 2;
      if (font === 'Helvetica' || background === GOLD_TINT) {
        if (doc.y + h > bottomLimit) {
          doc.addPage();
          drawHeader();
          doc.font(font).fontSize(fontSize);
        }
      }
      const y = doc.y;
      if (background) doc.rect(left, y, contentW, h).fill(background);
      let x = left;
      cells.forEach((c, i) => {
        doc.fillColor(color).text(c, x + pad, y + padY, { width: widths[i] - pad * 2, align: columns[i].align || 'left' });
        x += widths[i];
      });
      doc.moveTo(left, y + h).lineTo(left + contentW, y + h).lineWidth(0.4).strokeColor(RULE).stroke();
      doc.x = left;
      doc.y = y + h;
    };
    function drawHeader() {
      drawCells(columns.map((c) => pdfSafe(c.header)), 'Helvetica-Bold', 4.5, '#ffffff', BRAND);
    }
    ensureSpace(50);
    drawHeader();
    if (!rows.length) {
      doc.font('Helvetica-Oblique').fontSize(8).fillColor(MUTED).text(pdfSafe(empty), left + pad, doc.y + 6, { width: contentW });
      doc.x = left;
      return;
    }
    rows.forEach((row, i) => drawCells(columns.map((c) => c.value(row)), 'Helvetica', 3.5, INK, i % 2 ? ZEBRA : null));
    drawCells(columns.map((c) => pdfSafe(c.total || '')), 'Helvetica-Bold', 3.5, BRAND_DARK, GOLD_TINT);
  }

  // ---- Cover band
  doc.rect(0, 0, pageW, 112).fill(BRAND);
  doc.rect(0, 112, pageW, 3).fill(GOLD);
  doc.font('Times-Bold').fontSize(30).fillColor('#ffffff').text('UTC TRAVEL', left, 28, { characterSpacing: 2, lineBreak: false });
  doc.font('Times-Italic').fontSize(17).fillColor('#ffffff').text('Campaign Sales Report', left, 72, { lineBreak: false });
  const metaX = pageW - MARGIN - 330;
  ([
    ['Campaign', report.campaignLabel],
    ['Report period', rangeLabel],
    ['Generated on', `${report.generatedAt.toLocaleString('en-IN', { timeZone: REPORT_TIME_ZONE, dateStyle: 'medium', timeStyle: 'short' })} IST`],
    ['Prepared by', meta.preparedBy],
  ] as const).forEach(([label, value], i) => {
    const y = 28 + i * 17;
    doc.font('Helvetica').fontSize(7.5).fillColor('#f3e3c4').text(label.toUpperCase(), metaX, y, { characterSpacing: 0.6, lineBreak: false });
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#ffffff');
    doc.text(fit(value, 235), metaX + 92, y - 1, { lineBreak: false });
  });
  doc.x = left;
  doc.y = 122;

  // ---- Totals
  sectionTitle('Totals');
  const cards: Array<[string, string, string]> = [
    ['Enquiries received', int(t.enquiries), 'New enquiries in the period'],
    ['Leads received', int(t.leads), 'Sales leads created'],
    ['Leads converted', int(t.converted), `${pct(t.conversionRate)} conversion rate`],
    ['Confirmed bookings', int(t.bookings), 'Created in the period'],
    ['Total sales value', money(t.salesValue), 'Confirmed bookings'],
    ['Collected', money(t.collected), 'Net of refunds'],
    ['Pending payments', money(t.pending), 'Outstanding on confirmed bookings'],
    ['Cancelled bookings', int(t.cancelledBookings), `Value ${money(t.cancelledValue)}`],
  ];
  const gap = 10;
  const cardW = (contentW - gap * 3) / 4;
  const cardH = 56;
  const cardsTop = doc.y + 2;
  cards.forEach(([label, value, note], i) => {
    const x = left + (i % 4) * (cardW + gap);
    const y = cardsTop + Math.floor(i / 4) * (cardH + gap);
    doc.roundedRect(x, y, cardW, cardH, 6).lineWidth(0.8).fillAndStroke('#ffffff', RULE);
    doc.rect(x, y + 8, 2.5, cardH - 16).fill(GOLD);
    doc.font('Helvetica-Bold').fontSize(7).fillColor(MUTED).text(label.toUpperCase(), x + 12, y + 9, { characterSpacing: 0.5, lineBreak: false });
    doc.font('Times-Bold').fontSize(16).fillColor(BRAND);
    doc.text(fit(value, cardW - 22), x + 12, y + 20, { lineBreak: false });
    doc.font('Helvetica').fontSize(6.8).fillColor(MUTED);
    doc.text(fit(note, cardW - 22), x + 12, y + 41, { lineBreak: false });
  });
  doc.x = left;
  doc.y = cardsTop + 2 * (cardH + gap);
  if (mixed) {
    doc.font('Helvetica').fontSize(8).fillColor(BRAND).text(MIXED_CURRENCY_NOTE, left, doc.y, { width: contentW });
  }

  // ---- Campaign and people performance
  const amounts = [
    { header: `Sales Value${unit}`, width: 1.5, align: 'right' as const, value: (r: { salesValue: number }) => num(r.salesValue), total: num(t.salesValue) },
    { header: `Collected${unit}`, width: 1.5, align: 'right' as const, value: (r: { collected: number }) => num(r.collected), total: num(t.collected) },
    { header: `Pending${unit}`, width: 1.5, align: 'right' as const, value: (r: { pending: number }) => num(r.pending), total: num(t.pending) },
  ];
  const counts = [
    { header: 'Conv. %', width: 0.8, align: 'right' as const, value: (r: { conversionRate: number }) => pct(r.conversionRate), total: pct(t.conversionRate) },
    { header: 'Bookings', width: 0.9, align: 'right' as const, value: (r: { bookings: number }) => int(r.bookings), total: int(t.bookings) },
    { header: 'Cancelled', width: 0.9, align: 'right' as const, value: (r: { cancelledBookings: number }) => int(r.cancelledBookings), total: int(t.cancelledBookings) },
  ];
  sectionTitle('Campaign Summary');
  table<CampaignSummaryRow>([
    { header: 'Campaign Name', width: 3.2, value: (r) => short(r.campaign), total: 'Total' },
    { header: 'Enquiries', width: 0.9, align: 'right', value: (r) => int(r.enquiries), total: int(t.enquiries) },
    { header: 'Leads', width: 0.8, align: 'right', value: (r) => int(r.leads), total: int(t.leads) },
    { header: 'Converted', width: 0.9, align: 'right', value: (r) => int(r.converted), total: int(t.converted) },
    ...counts, ...amounts,
  ], report.campaigns, 'No records for this campaign and period.');

  const people = (title: string, rows: PerformanceRow[]) => {
    sectionTitle(`${title} Performance`);
    table<PerformanceRow>([
      { header: title, width: 2.4, value: (r) => short(r.name), total: 'Total' },
      { header: 'Employee ID', width: 1.2, value: (r) => pdfSafe(r.code) },
      { header: 'Leads', width: 0.8, align: 'right', value: (r) => int(r.leadsReceived), total: int(t.leads) },
      { header: 'Converted', width: 0.9, align: 'right', value: (r) => int(r.leadsConverted), total: int(t.converted) },
      ...counts, ...amounts,
    ], rows, 'No sales activity in this period.');
  };
  people('Sales Executive', report.executives);
  people('Sales Manager', report.managers);

  // ---- Notes
  ensureSpace(80);
  doc.y += 14;
  doc.font('Helvetica-Bold').fontSize(8).fillColor(INK).text('Notes', left, doc.y);
  doc.font('Helvetica').fontSize(7).fillColor(MUTED);
  for (const note of REPORT_NOTES) doc.text(pdfSafe(`- ${note}`), left, doc.y + 1, { width: contentW });
  doc.x = left;

  // ---- Records, campaign by campaign
  const paymentText = (r: CampaignReportRow) => {
    const lines = paymentLines(r);
    const shown = lines.slice(0, MAX_PAYMENT_LINES).map(short);
    if (lines.length > shown.length) shown.push(`+ ${lines.length - shown.length} more (see Excel)`);
    if (r.booking) shown.push(`Collected ${num(r.collected || 0)}`, `Pending ${num(r.balance || 0)}`);
    return shown.join('\n');
  };
  const bookingText = (r: CampaignReportRow) => {
    if (!r.booking) return short(noBookingText(r));
    const b = r.booking;
    return [
      short(b.ref), `Booked ${day(b.date)}`, r.destination ? short(r.destination) : '', b.travelDate ? short(`Travel ${b.travelDate}`) : '', b.cancelled ? 'CANCELLED' : '',
    ].filter(Boolean).join('\n');
  };
  const rowsByCampaign = new Map<string, CampaignReportRow[]>();
  for (const row of report.rows) {
    const list = rowsByCampaign.get(row.campaignKey);
    if (list) list.push(row);
    else rowsByCampaign.set(row.campaignKey, [row]);
  }
  for (const c of report.campaigns) {
    const rows = rowsByCampaign.get(c.key) || [];
    sectionTitle(`Sales Details: ${c.campaign}`, `${int(rows.length)} record(s). Totals exclude cancelled bookings.`);
    table<CampaignReportRow>([
      { header: 'Enquiry / Lead Reference', width: 1.7, value: (r) => short(r.reference), total: 'Total' },
      { header: 'Enquiry Date', width: 0.95, value: (r) => day(r.enquiryDate) },
      { header: 'Customer Name', width: 1.2, value: (r) => short(r.customerName) },
      { header: 'Phone Number', width: 1.25, value: (r) => short(r.phone) },
      { header: 'Campaign Name', width: 1.25, value: (r) => short(r.campaign) },
      { header: 'Sales Executive', width: 1.1, value: (r) => short(r.executive) },
      { header: 'Sales Manager', width: 1.1, value: (r) => short(r.manager) },
      { header: 'Booking Details', width: 1.6, value: bookingText, total: `${int(c.bookings)} confirmed` },
      { header: `Booking Amount${unit}`, width: 1.15, align: 'right', value: (r) => (r.bookingAmount === null ? NOT_AVAILABLE : num(r.bookingAmount)), total: num(c.salesValue) },
      { header: 'Payment Details', width: 1.75, value: paymentText, total: `Collected ${num(c.collected)}\nPending ${num(c.pending)}` },
      { header: 'Payment Status', width: 0.95, value: (r) => short(r.paymentStatus) },
      { header: 'Conversion Status', width: 1.05, value: conversionText, total: `${int(c.converted)} of ${int(c.leads)} leads` },
    ], rows, 'No records.', 6.6);
  }

  // ---- Page numbers
  const pages = doc.bufferedPageRange();
  for (let i = 0; i < pages.count; i++) {
    doc.switchToPage(pages.start + i);
    doc.page.margins.bottom = 0; // writing inside the bottom margin must not create a new page
    const y = doc.page.height - MARGIN - 6;
    doc.moveTo(left, y - 6).lineTo(pageW - MARGIN, y - 6).lineWidth(0.5).strokeColor(RULE).stroke();
    doc.font('Helvetica').fontSize(7).fillColor(MUTED).text('UTC Travel CRM  |  Confidential - for internal use only', left, y, { lineBreak: false });
    doc.text(`Page ${i + 1} of ${pages.count}`, left + contentW / 2, y, { width: contentW / 2, align: 'right', lineBreak: false });
  }
  doc.end();
  return result;
}
