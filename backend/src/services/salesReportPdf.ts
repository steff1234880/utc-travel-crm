/**
 * Renders a SalesReport as a branded, multi-page PDF with pdfkit (pure JavaScript: no browser or native
 * dependencies, so it works in the slim production container). Output is streamed to the given writable.
 */
import PDFDocument from 'pdfkit';
import type { Writable } from 'stream';
import { REPORT_TIME_ZONE, SalesReport } from './salesReportService';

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

type Align = 'left' | 'right' | 'center';
interface Column<T> {
  header: string;
  width: number; // relative weight
  align?: Align;
  value: (row: T) => string;
}

/** Standard PDF fonts only cover Latin-1 (WinAnsi); replace anything else so text never renders as garbage. */
export function pdfSafe(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[–—]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/[^\n\x20-\x7E\xA0-\xFF]/g, '?');
}

const fmtNumber = (n: number) => n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtInt = (n: number) => n.toLocaleString('en-IN');
const fmtDate = (d: Date | null | undefined) =>
  d ? d.toLocaleDateString('en-IN', { timeZone: REPORT_TIME_ZONE, day: '2-digit', month: 'short', year: 'numeric' }) : '-';
const fmtDateTime = (d: Date) =>
  d.toLocaleString('en-IN', { timeZone: REPORT_TIME_ZONE, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) + ' IST';
const fmtRangeDate = (ymd: string) => fmtDate(new Date(`${ymd}T12:00:00+05:30`));
const pct = (n: number) => `${n.toFixed(1)}%`;

export function renderSalesReportPdf(report: SalesReport, out: Writable, meta: { preparedBy: string }): Promise<void> {
  const currency = report.currency === 'MIXED' ? '' : report.currency;
  const money = (n: number) => (currency ? `${currency} ${fmtNumber(n)}` : fmtNumber(n));
  const rangeLabel = report.range.from === report.range.to
    ? fmtRangeDate(report.range.from)
    : `${fmtRangeDate(report.range.from)} - ${fmtRangeDate(report.range.to)}`;

  const doc = new PDFDocument({
    size: 'A4',
    layout: 'landscape',
    margins: { top: MARGIN, bottom: MARGIN + FOOTER_SPACE, left: MARGIN, right: MARGIN },
    bufferPages: true,
    info: {
      Title: `UTC Travel CRM - Sales Report (${report.range.from} to ${report.range.to})`,
      Author: 'UTC Travel CRM',
      Subject: 'Date-wise Sales Report',
      Creator: 'UTC Travel CRM',
    },
  });

  const done = new Promise<void>((resolve, reject) => {
    out.on('finish', () => resolve());
    out.on('error', reject);
    doc.on('error', reject);
  });
  doc.pipe(out);

  const pageW = () => doc.page.width;
  const left = MARGIN;
  const contentW = () => pageW() - MARGIN * 2;
  const bottomLimit = () => doc.page.height - doc.page.margins.bottom;

  // Running header on continuation pages
  doc.on('pageAdded', () => {
    doc.save();
    doc.rect(0, 0, pageW(), 4).fill(BRAND);
    doc.rect(0, 4, pageW(), 1.2).fill(GOLD);
    doc.font('Times-Bold').fontSize(10).fillColor(BRAND).text('UTC TRAVEL', left, 14, { lineBreak: false });
    doc.font('Helvetica').fontSize(8).fillColor(MUTED)
      .text(pdfSafe(`Sales Report  |  ${rangeLabel}`), left, 16, { width: contentW(), align: 'right', lineBreak: false });
    doc.restore();
    doc.y = 38;
    doc.x = left;
  });

  /** Shorten single-line text to fit a width in the current font (pdfkit would otherwise wrap it). */
  const fit = (text: string, width: number) => {
    let t = pdfSafe(text).replace(/\n/g, ' ');
    if (doc.widthOfString(t) <= width) return t;
    while (t.length > 1 && doc.widthOfString(`${t}...`) > width) t = t.slice(0, -1);
    return `${t.trimEnd()}...`;
  };

  const ensureSpace = (needed: number) => {
    if (doc.y + needed > bottomLimit()) doc.addPage();
  };

  const sectionTitle = (title: string, subtitle?: string) => {
    ensureSpace(70);
    doc.moveDown(0.6);
    const y = doc.y;
    doc.font('Times-Bold').fontSize(14).fillColor(BRAND).text(pdfSafe(title), left, y);
    doc.moveTo(left, doc.y + 2).lineTo(left + 46, doc.y + 2).lineWidth(1.5).strokeColor(GOLD).stroke();
    doc.y += 6;
    if (subtitle) {
      doc.font('Helvetica').fontSize(8).fillColor(MUTED).text(pdfSafe(subtitle), left, doc.y, { width: contentW() });
    }
    doc.y += 4;
  };

  function table<T>(columns: Column<T>[], rows: T[], opts: { empty: string; totals?: string[] }) {
    const totalWeight = columns.reduce((s, c) => s + c.width, 0);
    const widths = columns.map((c) => (c.width / totalWeight) * contentW());
    const padX = 4;
    const fontSize = 7.4;

    const drawHeader = () => {
      doc.font('Helvetica-Bold').fontSize(7.4);
      const h = Math.max(...columns.map((c, i) => doc.heightOfString(pdfSafe(c.header), { width: widths[i] - padX * 2 }))) + 9;
      ensureSpace(h + 18);
      const y = doc.y;
      doc.rect(left, y, contentW(), h).fill(BRAND);
      let x = left;
      columns.forEach((c, i) => {
        doc.fillColor('#ffffff').text(pdfSafe(c.header), x + padX, y + 4.5, { width: widths[i] - padX * 2, align: c.align || 'left' });
        x += widths[i];
      });
      doc.y = y + h;
    };

    const drawRow = (cells: string[], index: number, style: 'body' | 'total') => {
      doc.font(style === 'total' ? 'Helvetica-Bold' : 'Helvetica').fontSize(fontSize);
      const h = Math.max(...cells.map((t, i) => doc.heightOfString(t, { width: widths[i] - padX * 2 }))) + 7;
      if (doc.y + h > bottomLimit()) {
        doc.addPage();
        drawHeader();
        doc.font(style === 'total' ? 'Helvetica-Bold' : 'Helvetica').fontSize(fontSize);
      }
      const y = doc.y;
      if (style === 'total') doc.rect(left, y, contentW(), h).fill(GOLD_TINT);
      else if (index % 2 === 1) doc.rect(left, y, contentW(), h).fill(ZEBRA);
      let x = left;
      cells.forEach((t, i) => {
        doc.fillColor(style === 'total' ? BRAND_DARK : INK).text(t, x + padX, y + 3.5, { width: widths[i] - padX * 2, align: columns[i].align || 'left' });
        x += widths[i];
      });
      doc.moveTo(left, y + h).lineTo(left + contentW(), y + h).lineWidth(0.4).strokeColor(RULE).stroke();
      doc.y = y + h;
    };

    drawHeader();
    if (rows.length === 0) {
      doc.font('Helvetica-Oblique').fontSize(8).fillColor(MUTED).text(pdfSafe(opts.empty), left + padX, doc.y + 6, { width: contentW() });
      doc.y += 6;
    } else {
      rows.forEach((row, i) => drawRow(columns.map((c) => pdfSafe(c.value(row))), i, 'body'));
    }
    if (opts.totals && rows.length > 0) drawRow(opts.totals.map(pdfSafe), 0, 'total');
    doc.x = left;
  }

  // ------------------------------------------------------------------ Cover band
  const s = report.summary;
  doc.rect(0, 0, pageW(), 112).fill(BRAND);
  doc.rect(0, 112, pageW(), 3).fill(GOLD);
  doc.font('Times-Bold').fontSize(30).fillColor('#ffffff').text('UTC TRAVEL', left, 28, { characterSpacing: 2, lineBreak: false });
  doc.font('Helvetica').fontSize(8.5).fillColor('#f3e3c4').text('C R M', left + 2, 64, { characterSpacing: 3, lineBreak: false });
  doc.font('Times-Italic').fontSize(17).fillColor('#ffffff').text('Date-wise Sales Report', left, 80, { lineBreak: false });

  const metaX = pageW() - MARGIN - 300;
  const metaLines: Array<[string, string]> = [
    ['Report period', rangeLabel],
    ['Generated on', fmtDateTime(report.generatedAt)],
    ['Prepared by', meta.preparedBy],
    ['Coverage', report.scope.description],
  ];
  metaLines.forEach(([k, v], i) => {
    const y = 30 + i * 17;
    doc.font('Helvetica').fontSize(7.5).fillColor('#f3e3c4').text(pdfSafe(k.toUpperCase()), metaX, y, { width: 90, characterSpacing: 0.6, lineBreak: false });
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#ffffff');
    doc.text(fit(v, 205), metaX + 92, y - 1, { lineBreak: false });
  });
  doc.y = 132;
  doc.x = left;

  // ------------------------------------------------------------------ Summary cards
  const cards: Array<[string, string, string]> = [
    ['Enquiries Received', fmtInt(s.enquiriesReceived), 'New enquiries in the period'],
    ['Leads Received', fmtInt(s.leadsReceived), 'Sales leads created'],
    ['Leads Converted', fmtInt(s.leadsConverted), `${pct(s.conversionRate)} conversion rate`],
    ['Bookings Confirmed', fmtInt(s.bookingsConfirmed), `${fmtInt(s.bookingsTotal)} created, ${fmtInt(s.bookingsCancelled)} cancelled`],
    ['Total Sales Value', money(s.totalSalesValue), `Avg booking ${money(s.averageBookingValue)}`],
    ['Collected', money(s.totalCollected), 'Against bookings in this period (net of refunds)'],
    ['Pending Payments', money(s.pendingAmount), 'Outstanding on confirmed bookings'],
    ['Cancelled Bookings', fmtInt(s.bookingsCancelled), `Value ${money(s.cancelledValue)}`],
  ];
  const perRow = 4;
  const gap = 10;
  const cardW = (contentW() - gap * (perRow - 1)) / perRow;
  const cardH = 60;
  sectionTitle('Executive Summary');
  const cardsTop = doc.y;
  cards.forEach(([label, value, sub], i) => {
    const x = left + (i % perRow) * (cardW + gap);
    const y = cardsTop + Math.floor(i / perRow) * (cardH + gap);
    doc.roundedRect(x, y, cardW, cardH, 6).lineWidth(0.8).fillAndStroke('#ffffff', RULE);
    doc.rect(x, y + 8, 2.5, cardH - 16).fill(GOLD);
    doc.font('Helvetica-Bold').fontSize(7).fillColor(MUTED).text(pdfSafe(label.toUpperCase()), x + 12, y + 9, { width: cardW - 20, characterSpacing: 0.5, lineBreak: false });
    doc.font('Times-Bold').fontSize(16).fillColor(BRAND);
    doc.text(fit(value, cardW - 22), x + 12, y + 21, { lineBreak: false });
    doc.font('Helvetica').fontSize(6.8).fillColor(MUTED);
    doc.text(fit(sub, cardW - 22), x + 12, y + 43, { lineBreak: false });
  });
  doc.y = cardsTop + Math.ceil(cards.length / perRow) * (cardH + gap);
  doc.font('Helvetica').fontSize(7.5).fillColor(MUTED).text(
    pdfSafe(`Cash received in the period: ${money(s.paymentsReceivedInPeriod)}   |   Refunds paid in the period: ${money(s.refundsInPeriod)}`),
    left, doc.y, { width: contentW() }
  );

  // ------------------------------------------------------------------ Performance
  const perfCols = (nameHeader: string, withTeam: boolean): Column<any>[] => [
    { header: nameHeader, width: 2.4, value: (r) => r.name },
    { header: 'Emp. ID', width: 1.1, value: (r) => r.code },
    ...(withTeam ? [{ header: 'Team', width: 0.7, align: 'right' as Align, value: (r: any) => fmtInt(r.teamSize || 0) }] : []),
    { header: 'Leads', width: 0.8, align: 'right', value: (r) => fmtInt(r.leadsReceived) },
    { header: 'Converted', width: 0.9, align: 'right', value: (r) => fmtInt(r.leadsConverted) },
    { header: 'Conv. %', width: 0.8, align: 'right', value: (r) => pct(r.conversionRate) },
    { header: 'Bookings', width: 0.9, align: 'right', value: (r) => fmtInt(r.bookings) },
    { header: 'Cancelled', width: 0.9, align: 'right', value: (r) => fmtInt(r.cancelledBookings) },
    { header: `Sales Value${currency ? ` (${currency})` : ''}`, width: 1.5, align: 'right', value: (r) => fmtNumber(r.salesValue) },
    { header: `Collected${currency ? ` (${currency})` : ''}`, width: 1.5, align: 'right', value: (r) => fmtNumber(r.collected) },
    { header: `Pending${currency ? ` (${currency})` : ''}`, width: 1.5, align: 'right', value: (r) => fmtNumber(r.pending) },
  ];
  const perfTotals = (withTeam: boolean) => [
    'Total', '', ...(withTeam ? [''] : []),
    fmtInt(s.leadsReceived), fmtInt(s.leadsConverted), pct(s.conversionRate), fmtInt(s.bookingsConfirmed), fmtInt(s.bookingsCancelled),
    fmtNumber(s.totalSalesValue), fmtNumber(s.totalCollected), fmtNumber(s.pendingAmount),
  ];

  sectionTitle('Sales Executive Performance', 'Leads by assignee (created in the period); bookings by the assignee of the booked lead.');
  table(perfCols('Sales Executive', false), report.executives, { empty: 'No sales activity in this period.', totals: perfTotals(false) });

  sectionTitle('Sales Manager Performance', 'Grouped by each executive\'s reporting manager in HR.');
  table(perfCols('Sales Manager', true), report.managers, { empty: 'No sales activity in this period.', totals: perfTotals(true) });

  sectionTitle('Lead Source Performance');
  table<any>([
    { header: 'Lead Source', width: 3, value: (r) => r.source },
    { header: 'Leads', width: 1, align: 'right', value: (r) => fmtInt(r.leadsReceived) },
    { header: 'Converted', width: 1, align: 'right', value: (r) => fmtInt(r.leadsConverted) },
    { header: 'Conv. %', width: 1, align: 'right', value: (r) => pct(r.conversionRate) },
    { header: 'Bookings', width: 1, align: 'right', value: (r) => fmtInt(r.bookings) },
    { header: `Sales Value${currency ? ` (${currency})` : ''}`, width: 1.6, align: 'right', value: (r) => fmtNumber(r.salesValue) },
  ], report.sources, { empty: 'No leads in this period.' });

  // ------------------------------------------------------------------ Bookings
  const bookingCols: Column<any>[] = [
    { header: 'Booking Ref', width: 1.25, value: (r) => r.bookingRef },
    { header: 'Booking Date', width: 1, value: (r) => fmtDate(r.bookingDate) },
    { header: 'Customer', width: 1.9, value: (r) => (r.customerContact ? `${r.customerName}\n${r.customerContact}` : r.customerName) },
    { header: 'Destination / Package', width: 1.6, value: (r) => r.destination },
    { header: 'Travel Date', width: 1, value: (r) => r.travelDate },
    { header: 'Sales Executive', width: 1.25, value: (r) => r.executive },
    { header: 'Lead Source', width: 1, value: (r) => r.leadSource },
    { header: 'Value', width: 1.05, align: 'right', value: (r) => fmtNumber(r.value) },
    { header: 'Collected', width: 1.05, align: 'right', value: (r) => fmtNumber(r.collected) },
    { header: 'Balance', width: 1.05, align: 'right', value: (r) => fmtNumber(r.balance) },
    { header: 'Payment', width: 0.85, align: 'center', value: (r) => r.paymentStatus },
  ];
  const confirmed = report.bookings.filter((b) => !b.cancelled);
  const cancelled = report.bookings.filter((b) => b.cancelled);

  sectionTitle('Confirmed Bookings', `${fmtInt(confirmed.length)} booking(s) created in the period. Amounts${currency ? ` in ${currency}` : ''}.`);
  table(bookingCols, confirmed, {
    empty: 'No confirmed bookings in this period.',
    totals: ['Total', '', '', '', '', '', '', fmtNumber(s.totalSalesValue), fmtNumber(s.totalCollected), fmtNumber(s.pendingAmount), ''],
  });

  sectionTitle('Cancelled Bookings', `${fmtInt(cancelled.length)} booking(s) created in the period and later cancelled.`);
  table(bookingCols, cancelled, {
    empty: 'No cancelled bookings in this period.',
    totals: ['Total', '', '', '', '', '', '', fmtNumber(s.cancelledValue), fmtNumber(cancelled.reduce((a, b) => a + b.collected, 0)), '0.00', ''],
  });

  // ------------------------------------------------------------------ Conversions
  sectionTitle('Sales Conversion Details', 'Leads received in the period that were won or booked.');
  table<any>([
    { header: 'Lead Date', width: 1, value: (r) => fmtDate(r.leadCreatedAt) },
    { header: 'Customer', width: 1.8, value: (r) => r.customerName },
    { header: 'Lead Source', width: 1.2, value: (r) => r.source },
    { header: 'Sales Executive', width: 1.5, value: (r) => r.executive },
    { header: 'Quotation', width: 1.3, value: (r) => r.quotationNumber },
    { header: 'Booking Ref', width: 1.3, value: (r) => r.bookingRef },
    { header: 'Booking Date', width: 1, value: (r) => fmtDate(r.bookingDate) },
    { header: 'Days to Convert', width: 0.9, align: 'right', value: (r) => (r.daysToConvert === null ? '-' : fmtInt(r.daysToConvert)) },
    { header: `Booked Value${currency ? ` (${currency})` : ''}`, width: 1.3, align: 'right', value: (r) => fmtNumber(r.value) },
  ], report.conversions, { empty: 'No conversions from leads received in this period.' });

  // ------------------------------------------------------------------ Leads
  sectionTitle('Leads Received', `${fmtInt(report.leads.length)} lead(s) created in the period, with customer details.`);
  table<any>([
    { header: 'Date', width: 0.9, value: (r) => fmtDate(r.createdAt) },
    { header: 'Customer', width: 1.5, value: (r) => r.customerName },
    { header: 'Contact', width: 2.1, value: (r) => r.customerContact || '-' },
    { header: 'Lead', width: 2, value: (r) => r.title },
    { header: 'Source', width: 1.1, value: (r) => r.source },
    { header: 'Sales Executive', width: 1.4, value: (r) => r.executive },
    { header: 'Stage / Status', width: 1, value: (r) => r.status },
    { header: 'Converted', width: 0.8, align: 'center', value: (r) => (r.converted ? 'Yes' : 'No') },
  ], report.leads, { empty: 'No leads in this period.' });

  // ------------------------------------------------------------------ Final totals
  ensureSpace(190);
  sectionTitle('Final Totals');
  const totals: Array<[string, string]> = [
    ['Enquiries received', fmtInt(s.enquiriesReceived)],
    ['Leads received', fmtInt(s.leadsReceived)],
    ['Leads converted', `${fmtInt(s.leadsConverted)} (${pct(s.conversionRate)})`],
    ['Bookings created / confirmed / cancelled', `${fmtInt(s.bookingsTotal)} / ${fmtInt(s.bookingsConfirmed)} / ${fmtInt(s.bookingsCancelled)}`],
    ['Total sales value (confirmed bookings)', money(s.totalSalesValue)],
    ['Total collected against these bookings', money(s.totalCollected)],
    ['Pending payment amount', money(s.pendingAmount)],
    ['Cancelled booking value', money(s.cancelledValue)],
    ['Cash received in the period (all payments)', money(s.paymentsReceivedInPeriod)],
    ['Refunds paid in the period', money(s.refundsInPeriod)],
  ];
  const boxW = Math.min(520, contentW());
  const boxTop = doc.y + 2;
  const lineH = 15;
  doc.roundedRect(left, boxTop, boxW, totals.length * lineH + 14, 6).lineWidth(1).fillAndStroke(GOLD_TINT, GOLD);
  totals.forEach(([k, v], i) => {
    const y = boxTop + 8 + i * lineH;
    const strong = i >= 4 && i <= 6;
    doc.font(strong ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.5).fillColor(INK).text(pdfSafe(k), left + 14, y, { width: boxW * 0.6, lineBreak: false });
    doc.font(strong ? 'Times-Bold' : 'Helvetica-Bold').fontSize(strong ? 10 : 8.5).fillColor(strong ? BRAND : INK)
      .text(pdfSafe(v), left + boxW * 0.55, y - (strong ? 1 : 0), { width: boxW * 0.45 - 14, align: 'right', lineBreak: false });
  });
  doc.y = boxTop + totals.length * lineH + 24;
  doc.font('Helvetica').fontSize(7).fillColor(MUTED).text(
    pdfSafe('Definitions: a lead is converted when it is Won or has a booking. Bookings are cancelled when the booking or its tour is cancelled. ' +
      'Collected = completed customer payments linked to the booking or its quotation, net of completed refunds. Dates are in IST.'),
    left, doc.y, { width: contentW() }
  );

  // ------------------------------------------------------------------ Footers with page numbers
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const savedBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0; // writing inside the bottom margin must not create a new page
    const y = doc.page.height - MARGIN - 6;
    doc.moveTo(left, y - 6).lineTo(pageW() - MARGIN, y - 6).lineWidth(0.5).strokeColor(RULE).stroke();
    doc.font('Helvetica').fontSize(7).fillColor(MUTED)
      .text('UTC Travel CRM  |  Confidential - for internal use only', left, y, { width: contentW() / 2, lineBreak: false });
    doc.text(`Page ${i - range.start + 1} of ${range.count}`, left + contentW() / 2, y, { width: contentW() / 2, align: 'right', lineBreak: false });
    doc.page.margins.bottom = savedBottom;
  }

  doc.end();
  return done;
}
