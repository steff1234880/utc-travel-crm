/**
 * Sales Report PDF integration test: real HTTP calls against a DISPOSABLE local PostgreSQL database.
 *
 * Refuses to run unless DATABASE_URL points at 127.0.0.1 / localhost. It writes rows tagged with a unique
 * prefix and deletes them afterwards, so never point it at a shared or production database:
 *   DATABASE_URL="postgresql://test@127.0.0.1:55439/sales_test" npx tsx tests/salesReport.integration.test.ts
 * Set SALES_REPORT_PDF_OUT=<path> to keep the generated sample PDF.
 */
import assert from 'assert';

const dbUrl = process.env.DATABASE_URL || '';
if (!/^postgres(ql)?:\/\/[^@]*@(127\.0\.0\.1|localhost)(:\d+)?\//.test(dbUrl) || /neon\.tech|render\.com|amazonaws/i.test(dbUrl)) {
  console.error('Refusing to run: DATABASE_URL must point at a disposable local database (127.0.0.1 / localhost).');
  process.exit(1);
}

import fs from 'fs';
import zlib from 'zlib';
import express from 'express';
import { PassThrough } from 'stream';
import type { AddressInfo } from 'net';
import prisma from '../src/utils/prisma';
import salesRoutes from '../src/routes/salesRoutes';
import { generateAccessToken } from '../src/utils/jwt.utils';
import { buildSalesReport, parseReportRange, resolveReportScope } from '../src/services/salesReportService';
import { renderSalesReportPdf } from '../src/services/salesReportPdf';

const TAG = `srtest${Date.now()}`;
let passed = 0;
let base = '';

async function step(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`  FAIL ${name}`);
    throw err;
  }
}

async function getJson(token: string, path: string) {
  const res = await fetch(`${base}/api/crm/sales${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
}

async function getPdf(token: string, path: string) {
  const res = await fetch(`${base}/api/crm/sales${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, type: res.headers.get('content-type') || '', disposition: res.headers.get('content-disposition') || '', buf };
}

/** Inflate the PDF's compressed content streams so tests can look for rendered text (pdfkit writes text as hex strings). */
function pdfContains(buf: Buffer, text: string): boolean {
  const hex = Buffer.from(text, 'latin1').toString('hex');
  const raw = buf.toString('latin1');
  const re = /stream\r?\n/g;
  let m: RegExpExecArray | null;
  let all = '';
  while ((m = re.exec(raw))) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    try { all += zlib.inflateSync(buf.subarray(start, end)).toString('latin1'); } catch { /* not deflated */ }
  }
  // Kerning splits a string into [<hex> kern <hex> ...] TJ arrays: join the hex parts of each array
  const decoded = (all.match(/\[[^\]]*\]\s*TJ/g) || [])
    .map((arr) => (arr.match(/<([0-9a-fA-F]*)>/g) || []).map((h) => h.slice(1, -1)).join(''))
    .join('\n')
    .toLowerCase();
  return decoded.includes(hex.toLowerCase());
}

/** IST wall-clock time -> Date */
const ist = (ymd: string, hm = '10:00') => new Date(`${ymd}T${hm}:00.000+05:30`);

async function main() {
  const app = express();
  app.use(express.json());
  app.use('/api/crm/sales', salesRoutes);
  const server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const role = (name: string) => prisma.role.upsert({ where: { name }, update: {}, create: { name } });
  const [adminRole, mgrRole, execRole, hrRole] = await Promise.all([role('Admin'), role('Sales Manager'), role('Sales Executive'), role('HR Manager')]);

  const mkUser = async (key: string, r: { id: string; name: string }) => {
    const email = `${TAG}-${key}@example.test`;
    const user = await prisma.user.create({ data: { email, passwordHash: 'not-a-real-hash', roleId: r.id } });
    return { user, token: generateAccessToken({ userId: user.id, email, roleId: r.id, roleName: r.name }) };
  };
  const admin = await mkUser('admin', adminRole);
  const mgrU = await mkUser('mgr', mgrRole);
  const ex1U = await mkUser('ex1', execRole);
  const ex2U = await mkUser('ex2', execRole);
  const hrU = await mkUser('hr', hrRole);

  const mgr = await prisma.employee.create({ data: { firstName: 'Meera', lastName: 'Manager', employeeId: `${TAG}-M`, userId: mgrU.user.id } });
  const ex1 = await prisma.employee.create({ data: { firstName: 'Arun', lastName: 'Exec', employeeId: `${TAG}-E1`, userId: ex1U.user.id, reportingManagerId: mgr.id } });
  const ex2 = await prisma.employee.create({ data: { firstName: 'Bina', lastName: 'Exec', employeeId: `${TAG}-E2`, userId: ex2U.user.id, reportingManagerId: mgr.id } });

  const custs = await Promise.all(
    ['Ravi', 'Sara', 'Tom', 'Uma', 'Old'].map((n, i) =>
      prisma.customer.create({ data: { firstName: n, lastName: 'Customer', email: `${TAG}-c${i}@example.test`, phone: `90000000${i}` } })
    )
  );

  // Period under test: 2026-11-01 .. 2026-11-30 (IST)
  const mkLead = async (title: string, customerId: string, assignedToId: string | null, createdAt: Date, source: string, status = 'NEW') => {
    const enquiry = await prisma.enquiry.create({
      data: { referenceNumber: `${TAG}-${title}`, source, customerId, destination: 'Bali', travelDate: '2027-01-10', createdAt },
    });
    return prisma.salesLead.create({ data: { title: `${TAG} ${title}`, source, customerId, assignedToId, createdAt, status, enquiryId: enquiry.id } });
  };
  const L1 = await mkLead('L1', custs[0].id, ex1.id, ist('2026-11-01', '00:05'), 'Facebook'); // first minute of the range (IST)
  const L2 = await mkLead('L2', custs[1].id, ex1.id, ist('2026-11-15'), 'Website');
  const L3 = await mkLead('L3', custs[2].id, ex2.id, ist('2026-11-30', '23:50'), 'Instagram', 'WON'); // last minutes (IST), won without booking
  const L4 = await mkLead('L4', custs[3].id, ex2.id, ist('2026-11-20'), 'Facebook');
  const L5 = await mkLead('L5', custs[4].id, ex1.id, ist('2026-10-31', '23:50'), 'Website'); // outside: day before (IST)

  let qn = 0;
  const mkBooking = async (leadId: string, customerId: string, amount: number, createdAt: Date, status = 'PENDING') => {
    qn++;
    const q = await prisma.quotation.create({
      data: {
        quotationNumber: `${TAG}-Q${qn}`, salesLeadId: leadId, customerId, validityDate: createdAt, basePrice: amount, finalAmount: amount,
        destination: 'Bali', travelDates: '10 Jan 2027', status: 'ACCEPTED', createdAt,
      },
    });
    const b = await prisma.bookingPreparation.create({
      data: { bookingRef: `${TAG}-B${qn}`, quotationId: q.id, customerId, preparedById: mgr.id, status, createdAt },
    });
    return { q, b };
  };
  const B1 = await mkBooking(L1.id, custs[0].id, 100000, ist('2026-11-05')); // ex1, fully paid
  const B2 = await mkBooking(L2.id, custs[1].id, 50000, ist('2026-11-18')); // ex1, partly paid + refund
  const B3 = await mkBooking(L4.id, custs[3].id, 80000, ist('2026-11-22'), 'CANCELLED'); // ex2, cancelled
  const B5 = await mkBooking(L5.id, custs[4].id, 999999, ist('2026-10-31', '12:00')); // outside range

  let tn = 0;
  const pay = async (customerId: string, amount: number, date: Date, link: { quotationId?: string; bookingPrepId?: string }, status = 'COMPLETED') => {
    tn++;
    const t = await prisma.financialTransaction.create({ data: { referenceNumber: `${TAG}-T${tn}`, type: 'INCOME', amount, date, status } });
    await prisma.customerPayment.create({ data: { transactionId: t.id, customerId, ...link } });
  };
  await pay(custs[0].id, 60000, ist('2026-11-05'), { bookingPrepId: B1.b.id, quotationId: B1.q.id });
  await pay(custs[0].id, 40000, ist('2026-12-02'), { quotationId: B1.q.id }); // paid after the period, still counts toward B1
  await pay(custs[1].id, 20000, ist('2026-11-19'), { bookingPrepId: B2.b.id });
  await pay(custs[1].id, 5000, ist('2026-11-20'), { bookingPrepId: B2.b.id }, 'PENDING'); // not collected
  await pay(custs[3].id, 10000, ist('2026-11-22'), { bookingPrepId: B3.b.id });
  await pay(custs[4].id, 7777, ist('2026-10-31', '12:00'), { bookingPrepId: B5.b.id }); // outside
  tn++;
  const rt = await prisma.financialTransaction.create({ data: { referenceNumber: `${TAG}-T${tn}`, type: 'REFUND', amount: 2000, date: ist('2026-11-25'), status: 'COMPLETED' } });
  await prisma.refund.create({ data: { transactionId: rt.id, customerId: custs[1].id, quotationId: B2.q.id } });

  const Q = '/report?from=2026-11-01&to=2026-11-30';
  /** The report limited to one executive's leads. No role can request it over HTTP any more; the scoping itself must still hold. */
  const ownReport = async (employeeId: string) => {
    const r = parseReportRange('2026-11-01', '2026-11-30');
    assert.ok(r.ok);
    return buildSalesReport(r.range, resolveReportScope({ isSuperOrAdmin: false, isSalesManager: false, isSalesExecutive: true, employeeId }));
  };

  try {
    await step('date parsing: inclusive IST day bounds and validation', async () => {
      const r = parseReportRange('2026-11-01', '2026-11-30');
      assert.ok(r.ok);
      if (r.ok) {
        assert.strictEqual(r.range.start.toISOString(), '2026-10-31T18:30:00.000Z');
        assert.strictEqual(r.range.end.toISOString(), '2026-11-30T18:29:59.999Z');
      }
      assert.strictEqual(parseReportRange('2026-11-30', '2026-11-01').ok, false);
      assert.strictEqual(parseReportRange('2026-02-30', '2026-03-01').ok, false);
      assert.strictEqual(parseReportRange('', '2026-03-01').ok, false);
    });

    await step('400 on bad dates, 401 without token, 403 for every role except admins', async () => {
      assert.strictEqual((await getJson(admin.token, '/report?from=2026-11-30&to=2026-11-01')).status, 400);
      assert.strictEqual((await getJson(admin.token, '/report/pdf?from=x&to=y')).status, 400);
      assert.strictEqual((await fetch(`${base}/api/crm/sales${Q}`)).status, 401);
      for (const u of [hrU, mgrU, ex1U, ex2U]) {
        assert.strictEqual((await getJson(u.token, Q)).status, 403);
        assert.strictEqual((await getPdf(u.token, `/report/pdf?from=2026-11-01&to=2026-11-30`)).status, 403);
      }
    });

    // The test DB may hold other data, so compare only the rows created here via per-person rows,
    // and totals on a DB that only has this test's data.
    const others = await prisma.salesLead.count({ where: { NOT: { title: { startsWith: TAG } } } });

    await step('admin: totals, conversions, collections, cancellations', async () => {
      const { status, body } = await getJson(admin.token, Q);
      assert.strictEqual(status, 200);
      const d = body.data;
      const e1 = d.executives.find((r: any) => r.code === `${TAG}-E1`);
      const e2 = d.executives.find((r: any) => r.code === `${TAG}-E2`);
      // ex1: leads L1, L2 (L5 outside), both converted via bookings; B1 100000 paid 100000, B2 50000 paid 20000-2000
      assert.deepStrictEqual(
        { l: e1.leadsReceived, c: e1.leadsConverted, b: e1.bookings, x: e1.cancelledBookings, v: e1.salesValue, col: e1.collected, p: e1.pending },
        { l: 2, c: 2, b: 2, x: 0, v: 150000, col: 118000, p: 32000 }
      );
      // ex2: L3 (won, no booking), L4 (booking cancelled -> converted by booking)
      assert.deepStrictEqual(
        { l: e2.leadsReceived, c: e2.leadsConverted, b: e2.bookings, x: e2.cancelledBookings, v: e2.salesValue },
        { l: 2, c: 2, b: 0, x: 1, v: 0 }
      );
      const m = d.managers.find((r: any) => r.code === `${TAG}-M`);
      assert.deepStrictEqual({ team: m.teamSize, l: m.leadsReceived, b: m.bookings, v: m.salesValue }, { team: 2, l: 4, b: 2, v: 150000 });
      if (others === 0) {
        const s = d.summary;
        assert.deepStrictEqual(
          [s.enquiriesReceived, s.leadsReceived, s.leadsConverted, s.bookingsTotal, s.bookingsConfirmed, s.bookingsCancelled],
          [4, 4, 4, 3, 2, 1]
        );
        assert.deepStrictEqual([s.totalSalesValue, s.totalCollected, s.pendingAmount, s.cancelledValue], [150000, 118000, 32000, 80000]);
        // Cash in the period: 60000 + 20000 + 10000 (the Dec payment and the pending one are excluded)
        assert.strictEqual(s.paymentsReceivedInPeriod, 90000);
        assert.strictEqual(s.refundsInPeriod, 2000);
      }
    });

    await step('own-leads scope covers only that executive\'s leads and bookings', async () => {
      const d = await ownReport(ex2.id);
      assert.strictEqual(d.scope.description, 'Leads assigned to you only');
      assert.deepStrictEqual(d.executives.map((r: any) => r.code), [`${TAG}-E2`]);
      assert.strictEqual(d.summary.leadsReceived, 2);
      assert.strictEqual(d.summary.enquiriesReceived, 2);
      assert.strictEqual(d.summary.bookingsTotal, 1);
      assert.strictEqual(d.summary.totalSalesValue, 0);
      assert.strictEqual(d.summary.paymentsReceivedInPeriod, 10000); // only B3's payment, not ex1's customers
      assert.strictEqual(d.summary.refundsInPeriod, 0);
    });

    await step('own-leads PDF excludes other executives\' customers', async () => {
      const out = new PassThrough();
      const parts: Buffer[] = [];
      out.on('data', (p) => parts.push(p));
      await renderSalesReportPdf(await ownReport(ex2.id), out, { preparedBy: 'test' });
      const own = Buffer.concat(parts);
      assert.ok(pdfContains(own, 'Uma Customer') && pdfContains(own, 'Tom Customer'), 'own customers must appear');
      assert.ok(!pdfContains(own, 'Ravi Customer') && !pdfContains(own, 'Sara Customer'), 'other executives\' customers must not appear');
      const adminPdf = await getPdf(admin.token, '/report/pdf?from=2026-11-01&to=2026-11-30');
      assert.ok(pdfContains(adminPdf.buf, 'Ravi Customer'), 'positive control: admin PDF shows them');
    });

    await step('admin sees the whole team', async () => {
      const { status, body } = await getJson(admin.token, Q);
      assert.strictEqual(status, 200);
      const codes = body.data.executives.map((r: any) => r.code);
      assert.ok(codes.includes(`${TAG}-E1`) && codes.includes(`${TAG}-E2`));
    });

    await step('single-day range respects IST boundaries', async () => {
      const { body } = await getJson(admin.token, '/report?from=2026-10-31&to=2026-10-31');
      const e1 = body.data.executives.find((r: any) => r.code === `${TAG}-E1`);
      assert.strictEqual(e1.leadsReceived, 1); // only L5 (23:50 IST on 31 Oct)
      assert.strictEqual(e1.salesValue, 999999);
    });

    await step('PDF download: valid, multi-page, numbered, attachment', async () => {
      const r = await getPdf(admin.token, '/report/pdf?from=2026-11-01&to=2026-11-30');
      assert.strictEqual(r.status, 200);
      assert.match(r.type, /application\/pdf/);
      assert.match(r.disposition, /attachment; filename="UTC-Sales-Report_2026-11-01_to_2026-11-30\.pdf"/);
      assert.strictEqual(r.buf.subarray(0, 5).toString(), '%PDF-');
      assert.ok(r.buf.subarray(-1024).toString().includes('%%EOF'));
      const pages = (r.buf.toString('latin1').match(/\/Type \/Page\b/g) || []).length;
      assert.ok(pages >= 2, `expected multiple pages, got ${pages}`);
      if (process.env.SALES_REPORT_PDF_OUT) fs.writeFileSync(process.env.SALES_REPORT_PDF_OUT, r.buf);
    });

    await step('booking of an archived (deleted) lead is still counted', async () => {
      // Deleting a lead that has quotations archives it instead (leadController); its booking and money must stay in the report.
      const before = (await getJson(admin.token, Q)).body.data;
      const exBefore = (await ownReport(ex2.id)).summary;
      const L6 = await mkLead('L6', custs[3].id, ex2.id, ist('2026-11-10'), 'Website');
      const B6 = await mkBooking(L6.id, custs[3].id, 30000, ist('2026-11-11'));
      await pay(custs[3].id, 30000, ist('2026-11-11'), { quotationId: B6.q.id });
      await prisma.salesLead.update({ where: { id: L6.id }, data: { status: 'ARCHIVED', pipelineStageId: null } });

      const after = (await getJson(admin.token, Q)).body.data;
      const e2 = after.executives.find((r: any) => r.code === `${TAG}-E2`);
      const e2Before = before.executives.find((r: any) => r.code === `${TAG}-E2`);
      assert.strictEqual(e2.bookings, e2Before.bookings + 1);
      assert.strictEqual(e2.salesValue, e2Before.salesValue + 30000);
      assert.strictEqual(e2.collected, e2Before.collected + 30000);
      assert.strictEqual(e2.leadsReceived, e2Before.leadsReceived, 'archived lead is not counted as a received lead');
      assert.strictEqual(after.summary.bookingsConfirmed, before.summary.bookingsConfirmed + 1);
      assert.strictEqual(after.summary.totalSalesValue, before.summary.totalSalesValue + 30000);
      assert.strictEqual(after.summary.totalCollected, before.summary.totalCollected + 30000);

      // It is in the assigned executive's scope and not in the other executive's
      const exAfter = (await ownReport(ex2.id)).summary;
      assert.strictEqual(exAfter.bookingsConfirmed, exBefore.bookingsConfirmed + 1);
      assert.strictEqual(exAfter.paymentsReceivedInPeriod, exBefore.paymentsReceivedInPeriod + 30000);
      const ex1Data = await ownReport(ex1.id);
      assert.ok(!ex1Data.executives.some((r: any) => r.code === `${TAG}-E2`));
    });

    await step('large report: 3000 bookings render in a reasonable time', async () => {
      const many = 3000;
      const leadRows = Array.from({ length: many }, (_, i) => ({
        id: `${TAG}-bulk-lead-${i}`, title: `${TAG} bulk ${i}`, source: i % 2 ? 'Facebook' : 'Website', customerId: custs[i % 4].id,
        assignedToId: i % 2 ? ex1.id : ex2.id, createdAt: ist('2025-03-10'), status: 'NEW',
      }));
      await prisma.salesLead.createMany({ data: leadRows });
      await prisma.quotation.createMany({
        data: leadRows.map((l, i) => ({
          id: `${TAG}-bulk-q-${i}`, quotationNumber: `${TAG}-BQ${i}`, salesLeadId: l.id, customerId: l.customerId,
          validityDate: ist('2025-03-10'), basePrice: 1000, finalAmount: 1000, createdAt: ist('2025-03-10'),
        })),
      });
      await prisma.bookingPreparation.createMany({
        data: leadRows.map((l, i) => ({
          bookingRef: `${TAG}-BB${i}`, quotationId: `${TAG}-bulk-q-${i}`, customerId: l.customerId, preparedById: mgr.id, createdAt: ist('2025-03-11'),
        })),
      });
      const t0 = Date.now();
      const r = await getPdf(admin.token, '/report/pdf?from=2025-03-01&to=2025-03-31');
      const ms = Date.now() - t0;
      assert.strictEqual(r.status, 200);
      const text = r.buf.toString('latin1');
      const pages = (text.match(/\/Type \/Page\b/g) || []).length;
      assert.ok(pages > 50, `expected many pages for ${many} rows, got ${pages}`);
      console.log(`      ${many} bookings + ${many} leads -> ${pages} pages, ${(r.buf.length / 1024 / 1024).toFixed(1)} MB in ${ms} ms`);
      assert.ok(ms < 120000);
    });
  } finally {
    // Clean up everything this test created
    const leadIds = (await prisma.salesLead.findMany({ where: { title: { startsWith: TAG } }, select: { id: true } })).map((l) => l.id);
    const qIds = (await prisma.quotation.findMany({ where: { salesLeadId: { in: leadIds } }, select: { id: true } })).map((q) => q.id);
    await prisma.customerPayment.deleteMany({ where: { customer: { email: { startsWith: TAG } } } });
    await prisma.refund.deleteMany({ where: { customer: { email: { startsWith: TAG } } } });
    await prisma.financialTransaction.deleteMany({ where: { referenceNumber: { startsWith: TAG } } });
    await prisma.bookingPreparation.deleteMany({ where: { quotationId: { in: qIds } } });
    await prisma.quotation.deleteMany({ where: { id: { in: qIds } } });
    await prisma.salesLead.deleteMany({ where: { id: { in: leadIds } } });
    await prisma.enquiry.deleteMany({ where: { referenceNumber: { startsWith: TAG } } });
    await prisma.customer.deleteMany({ where: { email: { startsWith: TAG } } });
    await prisma.employee.deleteMany({ where: { employeeId: { startsWith: TAG }, reportingManagerId: { not: null } } });
    await prisma.employee.deleteMany({ where: { employeeId: { startsWith: TAG } } });
    await prisma.auditLog.deleteMany({ where: { userEmail: { startsWith: TAG } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { email: { startsWith: TAG } } });
    server.close();
    await prisma.$disconnect();
  }
  console.log(`\nSales report integration: ${passed} steps passed`);
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});
