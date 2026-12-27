/**
 * Campaign Sales Report integration test: real HTTP calls against a DISPOSABLE local PostgreSQL database that
 * holds no other data. Refuses to run unless DATABASE_URL points at 127.0.0.1 / localhost:
 *   DATABASE_URL="postgresql://test@127.0.0.1:55441/campaign_test" npx tsx tests/campaignSalesReport.integration.test.ts
 * Set CAMPAIGN_REPORT_OUT=<folder> to keep the generated sample files.
 */
import assert from 'assert';

const dbUrl = process.env.DATABASE_URL || '';
if (!/^postgres(ql)?:\/\/[^@]*@(127\.0\.0\.1|localhost)(:\d+)?\//.test(dbUrl) || /neon\.tech|render\.com|amazonaws/i.test(dbUrl)) {
  console.error('Refusing to run: DATABASE_URL must point at a disposable local database (127.0.0.1 / localhost).');
  process.exit(1);
}

import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import express from 'express';
import ExcelJS from 'exceljs';
import type { AddressInfo } from 'net';
import prisma from '../src/utils/prisma';
import salesRoutes from '../src/routes/salesRoutes';
import { generateAccessToken } from '../src/utils/jwt.utils';
import { NO_CAMPAIGN, deriveCampaign, deriveCampaignId, parseCampaignFilter } from '../src/services/campaignSalesReportService';
import { excelSafe } from '../src/services/campaignSalesReportExcel';

const TAG = `crtest${Date.now()}`;
const FORMULA_NAME = '=HYPERLINK("http://example.test","x")';
let passed = 0;
let base = '';

async function step(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`  FAIL ${name}`);
    throw err;
  }
}

async function get(token: string | null, url: string) {
  const res = await fetch(`${base}/api/crm/sales${url}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  const buf = Buffer.from(await res.arrayBuffer());
  const type = res.headers.get('content-type') || '';
  return { status: res.status, type, disposition: res.headers.get('content-disposition') || '', buf, json: /json/.test(type) ? JSON.parse(buf.toString()) : null };
}

/** All text drawn in the PDF, one line per text operation (pdfkit writes text as compressed hex strings). */
function pdfText(buf: Buffer): string {
  const raw = buf.toString('latin1');
  const re = /stream\r?\n/g;
  let m: RegExpExecArray | null;
  let all = '';
  while ((m = re.exec(raw))) {
    const start = m.index + m[0].length;
    try { all += zlib.inflateSync(buf.subarray(start, raw.indexOf('endstream', start))).toString('latin1'); } catch { /* not deflated */ }
  }
  return (all.match(/\[[^\]]*\]\s*TJ/g) || [])
    .map((arr) => Buffer.from((arr.match(/<([0-9a-fA-F]*)>/g) || []).map((h) => h.slice(1, -1)).join(''), 'hex').toString('latin1'))
    .join('\n');
}

async function readExcel(buf: Buffer) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(buf as any);
  const table = (name: string) => {
    const sheet = book.getWorksheet(name)!;
    const headers = (sheet.getRow(1).values as any[]).slice(1).map(String);
    const rows: Array<Record<string, any>> = [];
    sheet.eachRow((row, n) => {
      if (n > 1) rows.push(Object.fromEntries(headers.map((h, i) => [h, row.getCell(i + 1).value])));
    });
    return { sheet, headers, rows: rows.slice(0, -1), total: rows[rows.length - 1] };
  };
  return { book, table };
}

/** IST wall-clock time -> Date */
const ist = (ymd: string, hm = '10:00') => new Date(`${ymd}T${hm}:00.000+05:30`);

async function main() {
  await step('campaign name: read only from trusted stored lead data', () => {
    const lead = 'Platform: Facebook\nMeta Lead ID: 1\n';
    assert.strictEqual(deriveCampaign({ message: `${lead}Campaign: Goa  Winter\nCampaign ID: 9` }), 'Goa Winter');
    assert.strictEqual(deriveCampaign({ message: `${lead}Campaign ID: 9\nAd: A` }), 'Campaign #9');
    assert.strictEqual(deriveCampaign({ message: `${lead}Form Answers: travel: x\nCampaign: Typed by customer` }), null);
    assert.strictEqual(deriveCampaign({ source: 'Website', message: 'Campaign: Typed by customer' }), null);
    assert.strictEqual(deriveCampaign({ source: 'WhatsApp - Kerala' }), 'Kerala');
    assert.strictEqual(deriveCampaign({ source: 'WhatsApp - Organic' }), null);
    assert.strictEqual(deriveCampaign({ source: 'WhatsApp - Meta Ad' }), null);
    assert.strictEqual(deriveCampaign({ source: 'Campaign Form - Dubai Expo' }), 'Dubai Expo');
    assert.strictEqual(deriveCampaign({ requirementNotes: 'Meta Campaign Attribution: Baku\nAd ID: 3' }), 'Baku');
    // connector_details inside a public webhook body is not trusted
    const payload = { connector_details: { campaign_name: 'Spoofed' } };
    assert.strictEqual(deriveCampaign({ metaRows: [{ type: 'LEADGEN', externalId: '1', rawPayload: payload }] }), null);
    assert.strictEqual(deriveCampaign({ metaRows: [{ type: 'LEADGEN_CONNECTOR', externalId: '1', rawPayload: payload }] }), 'Spoofed');
    assert.deepStrictEqual(deriveCampaignId({ message: `${lead}Campaign: Goa\nCampaign ID: 9` }), { id: '9', fromLeadForm: true });
    assert.deepStrictEqual(deriveCampaignId({ requirementNotes: 'Meta Campaign Attribution: Goa\nCampaign ID: 9' }), { id: '9', fromLeadForm: false });
    assert.strictEqual(deriveCampaignId({ message: `${lead}Form Answers: x\nCampaign ID: 9`, requirementNotes: 'Campaign ID: 9' }), null);
    assert.strictEqual(deriveCampaignId({ metaRows: [{ type: 'LEADGEN', externalId: '1', rawPayload: { connector_details: { campaign_id: '9' } } }] }), null);
    assert.strictEqual(parseCampaignFilter(['a', 'b']).ok, false);
    assert.strictEqual(parseCampaignFilter('   ').ok, false);
  });

  await step('spreadsheet formula injection guard', () => {
    for (const bad of ['=1+1', '+cmd|x', '-2+3', '@SUM(A1)', ' =1', '\t=1', '\uFF1D1']) assert.ok(excelSafe(bad).startsWith("'"), JSON.stringify(bad));
    for (const fine of ['+91 90000 00001', '9000000001', 'Ravi - Goa', 'UTC-2026/11/05-1']) assert.strictEqual(excelSafe(fine), fine);
    assert.strictEqual(excelSafe('a\u0000b'), 'ab');
  });

  assert.strictEqual(await prisma.salesLead.count(), 0, 'use an empty disposable database: totals are compared exactly');

  const app = express();
  app.use(express.json());
  app.use('/api/crm/sales', salesRoutes);
  const server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const mkUser = async (roleName: string) => {
    const role = await prisma.role.upsert({ where: { name: roleName }, update: {}, create: { name: roleName } });
    const email = `${TAG}-${role.id}@example.test`;
    const user = await prisma.user.create({ data: { email, passwordHash: 'not-a-real-hash', roleId: role.id } });
    return { user, token: generateAccessToken({ userId: user.id, email, roleId: role.id, roleName }) };
  };
  const [admin, ceo, superAdmin, mgrU, exU, hrU, supervisor] = await Promise.all(
    ['Admin', 'CEO / Super Admin', 'SUPER_ADMIN', 'Sales Manager', 'Sales Executive', 'HR Manager', 'Tour Supervisor'].map(mkUser)
  );
  const mgr = await prisma.employee.create({ data: { firstName: 'Meera', lastName: 'Manager', employeeId: `${TAG}-M`, userId: mgrU.user.id } });
  const ex1 = await prisma.employee.create({ data: { firstName: 'Arun', lastName: 'Exec', employeeId: `${TAG}-E1`, userId: exU.user.id, reportingManagerId: mgr.id } });
  const ex2 = await prisma.employee.create({ data: { firstName: 'Bina', lastName: 'Exec', employeeId: `${TAG}-E2` } });

  let n = 0;
  const mkCustomer = (firstName: string, phone: string | null) =>
    prisma.customer.create({ data: { firstName, lastName: 'Customer', email: `${TAG}-c${++n}@example.test`, phone } });
  const mkEnquiry = (ref: string, customerId: string, createdAt: Date, source: string, message?: string) =>
    prisma.enquiry.create({ data: { referenceNumber: `REF-${ref}`, source, message, customerId, destination: 'Bali', createdAt } });
  const mkLead = async (ref: string, o: { name: string; phone?: string | null; exec: string | null; at: Date; source: string; message?: string; status?: string }) => {
    const customer = await mkCustomer(o.name, o.phone === undefined ? `+9190000000${10 + n}` : o.phone);
    const enquiry = await mkEnquiry(ref, customer.id, o.at, o.source, o.message);
    const lead = await prisma.salesLead.create({
      data: { title: ref, source: o.source, customerId: customer.id, assignedToId: o.exec, createdAt: o.at, status: o.status || 'NEW', enquiryId: enquiry.id },
    });
    return { customer, enquiry, lead };
  };
  type Lead = Awaited<ReturnType<typeof mkLead>>;
  const mkQuote = (l: Lead, no: string, amount: number, createdAt: Date) =>
    prisma.quotation.create({
      data: { quotationNumber: `Q-${no}`, salesLeadId: l.lead.id, customerId: l.customer.id, validityDate: createdAt, basePrice: amount, finalAmount: amount, destination: 'Goa', travelDates: '10 Jan 2027', createdAt },
    });
  const mkBooking = async (l: Lead, no: string, amount: number, createdAt: Date, status = 'PENDING') => {
    const q = await mkQuote(l, no, amount, createdAt);
    const b = await prisma.bookingPreparation.create({ data: { bookingRef: `BK-${no}`, quotationId: q.id, customerId: l.customer.id, preparedById: mgr.id, status, createdAt } });
    return { q, b };
  };
  const pay = async (l: Lead, ref: string, amount: number, date: Date, link: { quotationId?: string; bookingPrepId?: string }, status = 'COMPLETED') => {
    const t = await prisma.financialTransaction.create({ data: { referenceNumber: ref, type: 'INCOME', amount, date, status, paymentMethod: 'UPI' } });
    await prisma.customerPayment.create({ data: { transactionId: t.id, customerId: l.customer.id, ...link } });
  };
  const metaRow = (externalId: string, type: string, rawPayload: any, enquiryId?: string) =>
    prisma.metaMessage.create({ data: { platform: 'META_LEADGEN', externalId, type, senderId: 'p', recipientId: 'f', direction: 'INBOUND', content: 'lead', rawPayload, enquiryId } });

  // Period under test: 2026-11-01 .. 2026-11-30 (IST)
  // Goa Winter: connector lead (first IST minute), message-only lead in other capitals, and an October lead booked in November
  const G1 = await mkLead('G1', { name: 'Ravi', phone: '+919000000001', exec: ex1.id, at: ist('2026-11-01', '00:05'), source: 'Facebook Lead Ad' });
  await metaRow('connector:g1', 'LEADGEN_CONNECTOR', { connector_details: { campaign_name: 'Goa Winter' } }, G1.enquiry.id);
  const G2 = await mkLead('G2', { name: 'Sara', exec: ex1.id, at: ist('2026-11-15'), source: 'Instagram Lead Ad', message: 'Platform: Instagram\nMeta Lead ID: g2\nCampaign: GOA WINTER\nLead Created: x' });
  const G3 = await mkLead('G3', { name: 'Oldie', exec: ex2.id, at: ist('2026-10-31', '23:50'), source: 'Facebook Lead Ad', message: 'Platform: Facebook\nMeta Lead ID: g3\nCampaign: Goa Winter' });
  // Bali Special: webhook lead with stored details; won without booking; and a webhook lead whose campaign is only on the unlinked connector copy
  const B1 = await mkLead('B1', { name: 'Tom', exec: ex2.id, at: ist('2026-11-20'), source: 'Facebook Lead Ad' });
  await metaRow('b1', 'LEADGEN', { graph_details: { campaign_name: 'Bali Special' } }, B1.enquiry.id);
  const B2 = await mkLead('B2', { name: 'Uma', exec: ex2.id, at: ist('2026-11-30', '23:50'), source: 'Facebook Lead Ad', status: 'WON', message: 'Platform: Facebook\nMeta Lead ID: b2' });
  await metaRow('b2', 'LEADGEN', { leadgen_id: 'b2' }, B2.enquiry.id);
  await metaRow('connector:b2', 'LEADGEN_CONNECTOR', { connector_details: { campaign_name: 'Bali Special' } });
  // Kerala: WhatsApp ad, booked after the period
  const K1 = await mkLead('K1', { name: 'Kiran', exec: null, at: ist('2026-11-10'), source: 'WhatsApp - Kerala' });
  // No campaign: hostile name and typed "Campaign:" line, no phone; an enquiry without a lead; an archived lead with a booking
  const N1 = await mkLead('N1', { name: FORMULA_NAME, phone: null, exec: ex1.id, at: ist('2026-11-12'), source: 'Website', message: 'Campaign: Typed by customer' });
  const looseCustomer = await mkCustomer('Loose', '+919000000099');
  const loose = await mkEnquiry('N2', looseCustomer.id, ist('2026-11-13'), 'Website');
  await prisma.enquiryAssignment.create({ data: { enquiryId: loose.id, employeeId: ex1.id } });
  const N3 = await mkLead('N3', { name: 'Archie', exec: ex2.id, at: ist('2026-11-14'), source: 'Website', status: 'ARCHIVED' });
  // Outside the period
  await mkLead('X1', { name: 'Outside', exec: ex1.id, at: ist('2026-12-01', '00:05'), source: 'WhatsApp - December Only' });

  const bG1 = await mkBooking(G1, 'G1', 100000, ist('2026-11-05'));
  await pay(G1, 'T1', 60000, ist('2026-11-05'), { bookingPrepId: bG1.b.id, quotationId: bG1.q.id });
  await pay(G1, 'T2', 40000, ist('2026-12-02'), { quotationId: bG1.q.id });
  const bG1b = await mkBooking(G1, 'G1b', 10000, ist('2026-11-06')); // second booking of the same lead
  const bG2 = await mkBooking(G2, 'G2', 50000, ist('2026-11-18'));
  await pay(G2, 'T3', 20000, ist('2026-11-19'), { bookingPrepId: bG2.b.id });
  await pay(G2, 'T4', 5000, ist('2026-11-20'), { bookingPrepId: bG2.b.id }, 'PENDING');
  const refund = await prisma.financialTransaction.create({ data: { referenceNumber: 'T5', type: 'REFUND', amount: 2000, date: ist('2026-11-25'), status: 'COMPLETED' } });
  await prisma.refund.create({ data: { transactionId: refund.id, customerId: G2.customer.id, quotationId: bG2.q.id } });
  await mkBooking(G3, 'G3', 30000, ist('2026-11-02'));
  const bB1 = await mkBooking(B1, 'B1', 80000, ist('2026-11-22'), 'CANCELLED');
  await pay(B1, 'T6', 10000, ist('2026-11-22'), { bookingPrepId: bB1.b.id });
  await mkBooking(K1, 'K1', 999999, ist('2026-12-05'));
  const bN3 = await mkBooking(N3, 'N3', 7000, ist('2026-11-16'));
  await pay(N3, 'T7', 7000, ist('2026-11-16'), { quotationId: bN3.q.id });
  const qN1 = await mkQuote(N1, 'N1', 5000, ist('2026-11-12'));
  await pay(N1, 'T8', 1500, ist('2026-11-12'), { quotationId: qN1.id });
  void bG1b;

  const P = 'from=2026-11-01&to=2026-11-30';
  const R = '/report/campaigns';

  try {
    await step('access: 401 without token, 403 for every other role, 200 for Admin / CEO / Super Admin (page, Excel, PDF)', async () => {
      for (const url of [`${R}?${P}`, `${R}/excel?${P}`, `${R}/pdf?${P}`]) {
        assert.strictEqual((await get(null, url)).status, 401, url);
        assert.strictEqual((await get('bad-token', url)).status, 401, url);
        for (const u of [mgrU, exU, hrU, supervisor]) {
          const r = await get(u.token, url);
          assert.strictEqual(r.status, 403, url);
          assert.ok(!r.buf.toString().includes('Ravi'));
        }
        for (const u of [admin, ceo, superAdmin]) assert.strictEqual((await get(u.token, url)).status, 200, url);
      }
    });

    await step('the date-wise Sales Report has the same access rule', async () => {
      for (const url of [`/report?${P}`, `/report/pdf?${P}`]) {
        assert.strictEqual((await get(null, url)).status, 401, url);
        for (const u of [mgrU, exU, hrU, supervisor]) assert.strictEqual((await get(u.token, url)).status, 403, url);
        for (const u of [admin, ceo, superAdmin]) assert.strictEqual((await get(u.token, url)).status, 200, url);
      }
    });

    await step('Sales Manager and Sales Executive keep the Sales dashboard, pipeline and bookings', async () => {
      for (const u of [mgrU, exU]) {
        for (const url of ['/dashboard', '/pipeline', '/bookings/preparations']) assert.strictEqual((await get(u.token, url)).status, 200, url);
      }
    });

    await step('400 on invalid dates or campaign', async () => {
      for (const q of ['from=2026-11-30&to=2026-11-01', 'from=x&to=y', '', `${P}&campaign=a&campaign=b`, `${P}&campaign=%20`]) {
        for (const p of ['', '/excel', '/pdf']) assert.strictEqual((await get(admin.token, `${R}${p}?${q}`)).status, 400, q);
      }
    });

    const all = (await get(admin.token, `${R}?${P}`)).json.data;
    const camp = (d: any, name: string) => d.campaigns.find((c: any) => c.campaign === name);
    const pick = (c: any) => [c.enquiries, c.leads, c.converted, c.bookings, c.cancelledBookings, c.salesValue, c.collected, c.pending, c.cancelledValue];

    await step('all campaigns: campaign-wise totals', () => {
      assert.deepStrictEqual(all.availableCampaigns.map((c: any) => c.label), ['Bali Special', 'Goa Winter', 'Kerala', 'No campaign recorded']);
      //                                                 enq lead conv book canc value   coll    pend   cancelled
      assert.deepStrictEqual(pick(camp(all, 'Goa Winter')), [2, 2, 2, 4, 0, 190000, 118000, 72000, 0]);
      assert.deepStrictEqual(pick(camp(all, 'Bali Special')), [2, 2, 1, 0, 1, 0, 0, 0, 80000]);
      assert.deepStrictEqual(pick(camp(all, 'Kerala')), [1, 1, 1, 0, 0, 0, 0, 0, 0]);
      assert.deepStrictEqual(pick(camp(all, 'No campaign recorded')), [3, 1, 0, 1, 0, 7000, 7000, 0, 0]);
      assert.deepStrictEqual(pick(all.totals), [8, 6, 4, 5, 1, 197000, 125000, 72000, 80000]);
      assert.strictEqual(all.totals.conversionRate, 66.67);
      assert.strictEqual(all.totalRows, 10); // 9 leads / enquiries, one of them with two bookings
    });

    await step('all campaigns: totals and people match the existing Sales Report', async () => {
      const old = (await get(admin.token, `/report?${P}`)).json.data;
      const s = old.summary;
      assert.deepStrictEqual(pick(all.totals), [
        // The date-wise report also counts B2 (Won without a booking) as converted
        s.enquiriesReceived, s.leadsReceived, s.leadsConverted - 1, s.bookingsConfirmed, s.bookingsCancelled, s.totalSalesValue, s.totalCollected, s.pendingAmount, s.cancelledValue,
      ]);
      const people = (rows: any[]) => rows.map((r) => [r.key, r.leadsReceived, r.bookings, r.cancelledBookings, r.salesValue, r.collected, r.pending]).sort();
      assert.deepStrictEqual(people(all.executives), people(old.executives));
    });

    await step('one campaign: only its records, any capitals, options stay complete', async () => {
      const goa = (await get(admin.token, `${R}?${P}&campaign=goa%20winter`)).json.data;
      assert.strictEqual(goa.campaign, 'Goa Winter');
      assert.deepStrictEqual(goa.campaigns.map((c: any) => c.campaign), ['Goa Winter']);
      assert.deepStrictEqual(pick(goa.totals), pick(camp(all, 'Goa Winter')));
      assert.deepStrictEqual(goa.rows.map((r: any) => [r.reference, r.booking?.ref]), [['REF-G3', 'BK-G3'], ['REF-G1', 'BK-G1'], ['REF-G1', 'BK-G1b'], ['REF-G2', 'BK-G2']]);
      assert.strictEqual(goa.availableCampaigns.length, 4);
      const none = (await get(admin.token, `${R}?${P}&campaign=${NO_CAMPAIGN}`)).json.data;
      assert.deepStrictEqual(none.rows.map((r: any) => r.reference), ['REF-N1', 'REF-N2', 'REF-N3']);
      const unknown = (await get(admin.token, `${R}?${P}&campaign=Nope`)).json.data;
      assert.deepStrictEqual([unknown.campaign, unknown.totalRows, unknown.totals.leads], ['Nope', 0, 0]);
    });

    await step('date filter: single IST day', async () => {
      const day = (await get(admin.token, `${R}?from=2026-11-01&to=2026-11-01`)).json.data;
      assert.deepStrictEqual(day.rows.map((r: any) => r.reference), ['REF-G1']);
      assert.strictEqual(day.totals.salesValue, 0); // booked on the 5th
      assert.strictEqual(day.rows[0].bookedOutsidePeriod.ref, 'BK-G1');
    });

    await step('record details; unavailable values are not invented', () => {
      const row = (ref: string) => all.rows.find((r: any) => r.reference === ref);
      assert.deepStrictEqual([row('REF-G1').executive, row('REF-G1').manager, row('REF-G1').paymentStatus], ['Arun Exec', 'Meera Manager', 'Paid']);
      assert.deepStrictEqual([row('REF-G2').collected, row('REF-G2').balance, row('REF-G2').paymentStatus], [18000, 32000, 'Partly paid']);
      assert.deepStrictEqual([row('REF-G3').manager, row('REF-G3').paymentStatus], [null, 'Unpaid']);
      assert.strictEqual(row('REF-B1').paymentStatus, 'Booking cancelled');
      assert.deepStrictEqual([row('REF-B2').booking, row('REF-B2').bookingAmount, row('REF-B2').converted, row('REF-B2').leadStatus], [null, null, false, 'Won']);
      assert.deepStrictEqual([row('REF-K1').executive, row('REF-K1').bookingAmount, row('REF-K1').bookedOutsidePeriod.ref], ['Unassigned', null, 'BK-K1']);
      assert.deepStrictEqual([row('REF-N1').campaign, row('REF-N1').phone, row('REF-N1').paymentStatus, row('REF-N1').payments[0].amount], [null, null, 'Paid without booking', 1500]);
      assert.deepStrictEqual([row('REF-N2').executive, row('REF-N2').converted], ['Arun Exec', false]);
    });

    const save = (name: string, buf: Buffer) => { if (process.env.CAMPAIGN_REPORT_OUT) fs.writeFileSync(path.join(process.env.CAMPAIGN_REPORT_OUT, name), buf); };

    await step('Excel: columns, types, totals, records and formula guard', async () => {
      const r = await get(admin.token, `${R}/excel?${P}`);
      assert.match(r.type, /spreadsheetml\.sheet/);
      assert.match(r.disposition, /attachment; filename="UTC-Sales-Report_All-Campaigns_2026-11-01_to_2026-11-30\.xlsx"/);
      save('all.xlsx', r.buf);
      const { book, table } = await readExcel(r.buf);
      assert.deepStrictEqual(book.worksheets.map((s) => s.name), ['Customer Details', 'Summary', 'Campaign Summary', 'Sales Performance']);
      const d = table('Customer Details');
      for (const h of ['Enquiry / Lead Reference', 'Customer Name', 'Phone Number', 'Campaign Name', 'Sales Executive', 'Sales Manager', 'Enquiry Date',
        'Booking Details', 'Booking Amount', 'Payment Details', 'Payment Status', 'Conversion Status']) assert.ok(d.headers.includes(h), h);
      assert.deepStrictEqual(d.rows.map((x) => x['Enquiry / Lead Reference']), all.rows.map((x: any) => x.reference));
      const g1 = d.rows.find((x) => x['Booking Details'] === 'BK-G1')!;
      assert.strictEqual((g1['Enquiry Date'] as Date).toISOString(), '2026-11-01T00:00:00.000Z'); // IST date, not the UTC one
      assert.strictEqual(g1['Phone Number'], '+919000000001');
      assert.strictEqual(g1['Booking Amount'], 100000);
      assert.match(g1['Payment Details'], /60,000\.00 \(UPI, T1\)\n.*40,000\.00 \(UPI, T2\)/);
      const g2 = d.rows.find((x) => x['Booking Details'] === 'BK-G2')!;
      assert.match(g2['Payment Details'], /Refund 2,000\.00/);
      assert.ok(!g2['Payment Details'].includes('T4'), 'pending payment is not listed as paid');
      const n1 = d.rows.find((x) => x['Enquiry / Lead Reference'] === 'REF-N1')!;
      assert.strictEqual(n1['Customer Name'], `'${FORMULA_NAME} Customer`);
      assert.deepStrictEqual([n1['Phone Number'], n1['Campaign Name'], n1['Booking Amount']], ['Not available', 'Not available', null]);
      assert.deepStrictEqual([d.total['Booking Amount'], d.total['Amount Collected'], d.total['Amount Pending']], [197000, 125000, 72000]);
      // The total row equals the sum of the confirmed rows above it
      const confirmed = d.rows.filter((x) => x['Booking Status'] === 'Confirmed');
      assert.strictEqual(confirmed.reduce((s, x) => s + x['Booking Amount'], 0), 197000);
      const c = table('Campaign Summary');
      assert.deepStrictEqual(c.rows.map((x) => [x['Campaign Name'], x['Sales Value (INR)']]), all.campaigns.map((x: any) => [x.campaign, x.salesValue]));
      assert.strictEqual(c.total['Collected (INR)'], 125000);
      for (const s of book.worksheets) s.eachRow((row) => row.eachCell((cell) => assert.notStrictEqual(cell.type, ExcelJS.ValueType.Formula)));
    });

    await step('PDF: layout, totals, campaign summary and records', async () => {
      const r = await get(admin.token, `${R}/pdf?${P}`);
      assert.match(r.type, /application\/pdf/);
      assert.match(r.disposition, /filename="UTC-Sales-Report_All-Campaigns_2026-11-01_to_2026-11-30\.pdf"/);
      assert.strictEqual(r.buf.subarray(0, 5).toString(), '%PDF-');
      save('all.pdf', r.buf);
      const t = pdfText(r.buf);
      for (const s of ['Campaign Sales Report', 'All Campaigns', 'Campaign Summary', 'Sales Executive Performance', 'Sales Manager Performance', 'INR 1,97,000.00', 'INR 1,25,000.00',
        'Sales Details: Goa Winter', 'Sales Details: Bali Special', 'Sales Details: Kerala', 'Sales Details: No campaign recorded', 'Not available', 'Partly paid', 'Converted']) assert.ok(t.includes(s), s);
      for (const row of all.rows) assert.ok(t.includes(row.reference), row.reference);
      assert.ok(!t.includes('REF-X1'));
    });

    await step('Excel and PDF of one campaign contain the same records as the page', async () => {
      const q = `${P}&campaign=Goa%20Winter`;
      const [x, p] = await Promise.all([get(admin.token, `${R}/excel?${q}`), get(admin.token, `${R}/pdf?${q}`)]);
      assert.match(x.disposition, /_Goa-Winter_/);
      save('goa.pdf', p.buf);
      const d = (await readExcel(x.buf)).table('Customer Details');
      assert.deepStrictEqual(d.rows.map((r) => r['Booking Details']), ['BK-G3', 'BK-G1', 'BK-G1b', 'BK-G2']);
      assert.strictEqual(d.total['Booking Amount'], 190000);
      const t = pdfText(p.buf);
      assert.ok(t.includes('INR 1,90,000.00') && t.includes('BK-G1b'));
      for (const other of ['REF-B1', 'REF-K1', 'REF-N1', 'Bali Special', 'Kerala']) assert.ok(!t.includes(other), other);
    });

    await step('regression: one campaign lists every customer it generated, converted or not, on the first sheet', async () => {
      const at = (day: number) => ist(`2026-09-${String(day).padStart(2, '0')}`);
      const meta = (id: string, extra: string) => `Platform: Facebook\nMeta Lead ID: ${id}\n${extra}`;
      // One Meta campaign (ID 777) reaching the CRM in five ways; only the first lead is booked
      const booked = await mkLead('S1', { name: 'Booked', exec: ex1.id, at: at(1), source: 'Facebook Lead Ad', message: meta('s1', 'Campaign: Goa_Leads_Old\nCampaign ID: 777') });
      await mkLead('S2', { name: 'Renamed', exec: ex1.id, at: at(2), source: 'Instagram Lead Ad', message: meta('s2', 'Campaign: Goa_Leads_Sep\nCampaign ID: 777') });
      await mkLead('S3', { name: 'IdOnly', exec: null, at: at(3), source: 'Facebook Lead Ad', message: meta('s3', 'Campaign ID: 777') });
      const wa = await mkLead('S4', { name: 'Whats', exec: ex2.id, at: at(4), source: 'WhatsApp - Goa' });
      await prisma.customerRequirement.create({ data: { salesLeadId: wa.lead.id, notes: 'Meta Campaign Attribution: Goa\nCampaign ID: 777' } });
      const s5 = await mkLead('S5', { name: 'Connector', exec: ex1.id, at: at(5), source: 'Facebook Lead Ad' });
      await metaRow('connector:s5', 'LEADGEN_CONNECTOR', { connector_details: { campaign_id: '777' } }, s5.enquiry.id);
      // Another campaign, a WhatsApp lead without the ID, and a lead without a campaign
      await mkLead('S6', { name: 'Kash', exec: ex1.id, at: at(6), source: 'WhatsApp - Kashmir' });
      await mkLead('S7', { name: 'NoId', exec: ex1.id, at: at(7), source: 'WhatsApp - Goa' });
      await mkLead('S8', { name: 'Walkin', exec: ex1.id, at: at(8), source: 'Referral', status: 'WON' });
      const b = await mkBooking(booked, 'S1', 45000, at(9));
      await pay(booked, 'TS1', 15000, at(9), { bookingPrepId: b.b.id });

      const q = 'from=2026-09-01&to=2026-09-30';
      const page = (await get(admin.token, `${R}?${q}`)).json.data;
      assert.deepStrictEqual(page.availableCampaigns.map((c: any) => c.label), ['Goa', 'Goa_Leads_Sep', 'Kashmir', 'No campaign recorded']);

      const ONE = ['REF-S1', 'REF-S2', 'REF-S3', 'REF-S4', 'REF-S5'];
      // The former name and the bare ID still find the campaign
      for (const name of ['Goa_Leads_Sep', 'Goa_Leads_Old', 'Campaign #777']) {
        const r = await get(admin.token, `${R}/excel?${q}&campaign=${encodeURIComponent(name)}`);
        assert.match(r.disposition, /_Goa-Leads-Sep_/);
        const { book, table } = await readExcel(r.buf);
        save('one-campaign.xlsx', r.buf);
        assert.strictEqual(book.worksheets[0].name, 'Customer Details');
        const d = table('Customer Details');
        assert.deepStrictEqual(d.rows.map((x) => x['Enquiry / Lead Reference']), ONE);
        assert.deepStrictEqual(d.rows.map((x) => x['Customer Name']), ['Booked', 'Renamed', 'IdOnly', 'Whats', 'Connector'].map((x) => `${x} Customer`));
        for (const x of d.rows) {
          assert.match(x['Phone Number'], /^\+9190000000/);
          assert.strictEqual(x['Campaign Name'], 'Goa_Leads_Sep');
          assert.ok(x['Enquiry Date'] instanceof Date);
        }
        assert.deepStrictEqual(d.rows.map((x) => x['Sales Executive']), ['Arun Exec', 'Arun Exec', 'Unassigned', 'Bina Exec', 'Arun Exec']);
        assert.deepStrictEqual(d.rows.map((x) => x['Sales Manager']), ['Meera Manager', 'Meera Manager', 'Not available', 'Not available', 'Meera Manager']);
        assert.deepStrictEqual(d.rows.map((x) => x['Conversion Status']), ['Converted', 'Not Converted', 'Not Converted', 'Not Converted', 'Not Converted']);
        assert.deepStrictEqual(d.rows.map((x) => x['Booking Amount']), [45000, null, null, null, null]);
        assert.match(d.rows[0]['Payment Details'], /15,000\.00 \(UPI, TS1\)/);
        assert.strictEqual(d.rows[1]['Booking Details'], 'No booking');
      }

      const d = (await readExcel((await get(admin.token, `${R}/excel?${q}`)).buf)).table('Customer Details');
      assert.deepStrictEqual(d.rows.map((x) => x['Enquiry / Lead Reference']).sort(), [...ONE, 'REF-S6', 'REF-S7', 'REF-S8']);
      const won = d.rows.find((x) => x['Enquiry / Lead Reference'] === 'REF-S8')!;
      assert.deepStrictEqual([won['Lead Status'], won['Conversion Status']], ['Won', 'Not Converted']);
      const pdf = pdfText((await get(admin.token, `${R}/pdf?${q}&campaign=Goa_Leads_Sep`)).buf);
      for (const ref of ONE) assert.ok(pdf.includes(ref), ref);
      assert.ok(!pdf.includes('REF-S6') && !pdf.includes('REF-S7'));
    });

    await step('empty period: valid Excel and PDF', async () => {
      const q = 'from=2020-01-01&to=2020-01-31';
      const [x, p] = await Promise.all([get(admin.token, `${R}/excel?${q}`), get(admin.token, `${R}/pdf?${q}`)]);
      assert.strictEqual((await readExcel(x.buf)).book.worksheets.length, 4);
      assert.ok(pdfText(p.buf).includes('No records for this campaign and period.'));
    });

    await step('large report: downloads contain all 3000 records, not the previewed page', async () => {
      const many = Array.from({ length: 3000 }, (_, i) => i);
      const at = ist('2025-03-10');
      const customerId = looseCustomer.id;
      await prisma.enquiry.createMany({ data: many.map((i) => ({ id: `e${i}`, referenceNumber: `BULK-${i}`, source: i % 2 ? 'WhatsApp - Kerala' : 'WhatsApp - Goa', customerId, createdAt: at })) });
      await prisma.salesLead.createMany({ data: many.map((i) => ({ id: `l${i}`, title: `b${i}`, source: 'WhatsApp', customerId, assignedToId: ex1.id, createdAt: at, enquiryId: `e${i}` })) });
      await prisma.quotation.createMany({ data: many.map((i) => ({ id: `q${i}`, quotationNumber: `BQ${i}`, salesLeadId: `l${i}`, customerId, validityDate: at, basePrice: 1000, finalAmount: 1000, createdAt: at })) });
      await prisma.bookingPreparation.createMany({ data: many.map((i) => ({ bookingRef: `BB${i}`, quotationId: `q${i}`, customerId, preparedById: mgr.id, createdAt: at })) });
      const q = 'from=2025-03-01&to=2025-03-31';
      const page = (await get(admin.token, `${R}?${q}`)).json.data;
      assert.deepStrictEqual([page.totalRows, page.rows.length], [3000, 50]);
      const t0 = Date.now();
      const x = await get(admin.token, `${R}/excel?${q}`);
      const t1 = Date.now();
      const p = await get(admin.token, `${R}/pdf?${q}`);
      console.log(`      Excel ${t1 - t0} ms, PDF ${Date.now() - t1} ms`);
      const d = (await readExcel(x.buf)).table('Customer Details');
      assert.strictEqual(d.rows.length, 3000);
      assert.strictEqual(d.total['Booking Amount'], 3000000);
      assert.strictEqual(new Set(pdfText(p.buf).match(/BULK-\d+/g)).size, 3000);
      const kerala = (await readExcel((await get(admin.token, `${R}/excel?${q}&campaign=Kerala`)).buf)).table('Customer Details');
      assert.strictEqual(kerala.rows.length, 1500);
    });
  } finally {
    server.close();
  }
  console.log(`\nCampaign sales report integration: ${passed} steps passed`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
