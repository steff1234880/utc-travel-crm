/**
 * Date-wise Sales Report: collects every matching record from the existing Sales models
 * (Enquiry, SalesLead, Quotation, BookingPreparation, CustomerPayment / Refund / FinancialTransaction, Tour).
 *
 * Access follows the existing Sales CRM rules (getLeadAccessContext):
 *   - CEO / Super Admin / Admin and Sales Managers: the whole sales team (as with scope=all today)
 *   - Sales Executives: only leads assigned to them, and the bookings / payments / customers of those leads
 *
 * Definitions (consistent with the Sales dashboard and Analytics):
 *   - Lead converted: lead status WON, pipeline stage Won, or a booking exists for one of its quotations
 *   - Booking: BookingPreparation created in the range; cancelled when its status or a linked Tour is cancelled
 *   - Sales value: final quotation amount of non-cancelled bookings
 *   - Collected: COMPLETED INCOME customer payments linked to the booking or its quotation, minus COMPLETED refunds
 *   - Dates are IST calendar days (same convention as the enquiry filters).
 */
import { Prisma } from '@prisma/client';
import prisma from '../utils/prisma';

export const REPORT_TZ_OFFSET = '+05:30';
export const REPORT_TIME_ZONE = 'Asia/Kolkata';
const MAX_RANGE_DAYS = 366 * 5;
const IN_CHUNK = 5000;

export type ReportScopeKind = 'TEAM' | 'OWN';

export interface ReportScope {
  kind: ReportScopeKind;
  employeeId: string | null;
  description: string;
}

export interface ReportAccess {
  isSuperOrAdmin: boolean;
  isSalesManager: boolean;
  isSalesExecutive: boolean;
  employeeId: string | null;
}

/** Map the existing lead-access context onto a report scope. Anyone who is not admin/manager sees own leads only. */
export function resolveReportScope(access: ReportAccess): ReportScope {
  if (access.isSuperOrAdmin || access.isSalesManager) {
    return { kind: 'TEAM', employeeId: access.employeeId, description: 'Entire sales team' };
  }
  return { kind: 'OWN', employeeId: access.employeeId, description: 'Leads assigned to you only' };
}

export interface ReportRange {
  from: string; // YYYY-MM-DD (IST)
  to: string;
  start: Date;
  end: Date;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Validate YYYY-MM-DD dates and convert them to the inclusive IST day range. */
export function parseReportRange(fromRaw: unknown, toRaw: unknown): { ok: true; range: ReportRange } | { ok: false; error: string } {
  const from = String(fromRaw ?? '').trim();
  const to = String(toRaw ?? '').trim();
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) return { ok: false, error: 'From Date and To Date are required (YYYY-MM-DD).' };
  const start = new Date(`${from}T00:00:00.000${REPORT_TZ_OFFSET}`);
  const end = new Date(`${to}T23:59:59.999${REPORT_TZ_OFFSET}`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || new Date(`${from}T12:00:00Z`).toISOString().slice(0, 10) !== from || new Date(`${to}T12:00:00Z`).toISOString().slice(0, 10) !== to) {
    return { ok: false, error: 'Invalid date.' };
  }
  if (start > end) return { ok: false, error: 'From Date must be on or before To Date.' };
  if ((end.getTime() - start.getTime()) / 86400000 > MAX_RANGE_DAYS) return { ok: false, error: 'Date range cannot exceed 5 years.' };
  return { ok: true, range: { from, to, start, end } };
}

function leadScopeWhere(scope: ReportScope): Prisma.SalesLeadWhereInput {
  const base: Prisma.SalesLeadWhereInput = { status: { notIn: ['ARCHIVED', 'DELETED'] } };
  if (scope.kind === 'OWN') base.assignedToId = scope.employeeId || '__NO_ASSIGNED_LEADS__';
  return base;
}

/**
 * Role scope for money records (bookings, payments, refunds). Unlike leadScopeWhere it ignores the lead's status:
 * deleting a lead that has quotations archives it (leadController), and its bookings and payments must still count.
 */
function ownerScopeWhere(scope: ReportScope): Prisma.SalesLeadWhereInput {
  return scope.kind === 'OWN' ? { assignedToId: scope.employeeId || '__NO_ASSIGNED_LEADS__' } : {};
}

export function chunk<T>(items: T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export const round2 = (n: number) => Math.round(n * 100) / 100;
export const isCancelledStatus = (s: unknown) => String(s || '').trim().toUpperCase() === 'CANCELLED';
export const isWonStage = (s: unknown) => String(s || '').trim().toUpperCase() === 'WON';

export interface PersonRef {
  id: string;
  employeeId: string;
  firstName: string;
  lastName: string;
  status: string;
  reportingManager: { id: string; employeeId: string; firstName: string; lastName: string; status: string } | null;
}

export const personSelect = {
  id: true, employeeId: true, firstName: true, lastName: true, status: true,
  reportingManager: { select: { id: true, employeeId: true, firstName: true, lastName: true, status: true } },
} satisfies Prisma.EmployeeSelect;

export const personName = (p: { firstName: string; lastName: string; status?: string } | null | undefined) =>
  p ? `${p.firstName} ${p.lastName}`.trim() + (p.status && p.status !== 'ACTIVE' ? ' (inactive)' : '') : 'Unassigned';

export const customerName = (c: { firstName: string; lastName: string | null }) => `${c.firstName} ${c.lastName || ''}`.trim();

export interface PerformanceRow {
  key: string;
  name: string;
  code: string;
  teamSize?: number;
  leadsReceived: number;
  leadsConverted: number;
  conversionRate: number;
  bookings: number;
  cancelledBookings: number;
  salesValue: number;
  collected: number;
  pending: number;
}

export interface BookingRow {
  bookingRef: string;
  bookingDate: Date;
  customerName: string;
  customerContact: string;
  destination: string;
  travelDate: string;
  executive: string;
  manager: string;
  leadSource: string;
  quotationNumber: string;
  value: number;
  collected: number;
  balance: number;
  paymentStatus: 'PAID' | 'PARTIAL' | 'UNPAID' | 'CANCELLED';
  cancelled: boolean;
}

export interface LeadRow {
  createdAt: Date;
  title: string;
  customerName: string;
  customerContact: string;
  source: string;
  executive: string;
  status: string;
  converted: boolean;
}

export interface ConversionRow {
  leadCreatedAt: Date;
  customerName: string;
  source: string;
  executive: string;
  quotationNumber: string;
  bookingRef: string;
  bookingDate: Date | null;
  daysToConvert: number | null;
  value: number;
}

export interface SourceRow {
  source: string;
  leadsReceived: number;
  leadsConverted: number;
  conversionRate: number;
  bookings: number;
  salesValue: number;
}

export interface SalesReport {
  range: ReportRange;
  scope: ReportScope;
  generatedAt: Date;
  currency: string;
  summary: {
    enquiriesReceived: number;
    leadsReceived: number;
    leadsConverted: number;
    conversionRate: number;
    bookingsTotal: number;
    bookingsConfirmed: number;
    bookingsCancelled: number;
    totalSalesValue: number;
    totalCollected: number;
    pendingAmount: number;
    cancelledValue: number;
    paymentsReceivedInPeriod: number;
    refundsInPeriod: number;
    averageBookingValue: number;
  };
  executives: PerformanceRow[];
  managers: PerformanceRow[];
  sources: SourceRow[];
  bookings: BookingRow[];
  leads: LeadRow[];
  conversions: ConversionRow[];
}

export function emptyPerf(key: string, name: string, code: string): PerformanceRow {
  return { key, name, code, leadsReceived: 0, leadsConverted: 0, conversionRate: 0, bookings: 0, cancelledBookings: 0, salesValue: 0, collected: 0, pending: 0 };
}

export function finalizePerf(rows: Map<string, PerformanceRow>): PerformanceRow[] {
  return [...rows.values()]
    .map((r) => ({
      ...r,
      salesValue: round2(r.salesValue),
      collected: round2(r.collected),
      pending: round2(r.pending),
      conversionRate: r.leadsReceived ? round2((r.leadsConverted / r.leadsReceived) * 100) : 0,
    }))
    .sort((a, b) => b.salesValue - a.salesValue || b.leadsReceived - a.leadsReceived || a.name.localeCompare(b.name));
}

export async function buildSalesReport(range: ReportRange, scope: ReportScope): Promise<SalesReport> {
  const scopedLead = leadScopeWhere(scope);
  const ownerLead = ownerScopeWhere(scope);
  const inRange = { gte: range.start, lte: range.end };

  // ---- Enquiries (Restricted roles: only enquiries whose lead is assigned to them)
  const enquiriesReceived = await prisma.enquiry.count({
    where: { createdAt: inRange, ...(scope.kind === 'OWN' ? { salesLead: scopedLead } : {}) },
  });

  // ---- Leads received in the range (all matching, no pagination)
  const leads = await prisma.salesLead.findMany({
    where: { ...scopedLead, createdAt: inRange },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true, title: true, source: true, status: true, createdAt: true,
      pipelineStage: { select: { name: true } },
      assignedTo: { select: personSelect },
      customer: { select: { firstName: true, lastName: true, email: true, phone: true } },
      quotations: {
        select: {
          quotationNumber: true, finalAmount: true,
          bookingPrep: { select: { bookingRef: true, createdAt: true, status: true } },
        },
      },
    },
  });

  // ---- Bookings created in the range
  const bookingsRaw = await prisma.bookingPreparation.findMany({
    where: { createdAt: inRange, quotation: { salesLead: ownerLead } },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true, bookingRef: true, status: true, createdAt: true,
      customer: { select: { firstName: true, lastName: true, email: true, phone: true } },
      tours: { select: { status: true, startDate: true } },
      quotation: {
        select: {
          id: true, quotationNumber: true, destination: true, travelDates: true, finalAmount: true, currency: true,
          tours: { select: { status: true, startDate: true } },
          salesLead: {
            select: {
              source: true, createdAt: true,
              assignedTo: { select: personSelect },
              enquiry: { select: { travelDate: true, destination: true, package: { select: { title: true } } } },
            },
          },
        },
      },
    },
  });

  // ---- Payments and refunds for those bookings (any payment date)
  const bookingIds = bookingsRaw.map((b) => b.id);
  const quotationIds = bookingsRaw.map((b) => b.quotation.id);
  const paidByBooking = new Map<string, number>();
  const paidByQuotation = new Map<string, number>();
  const seenPayments = new Set<string>();
  for (const ids of chunk(bookingIds)) {
    const payments = await prisma.customerPayment.findMany({
      where: { bookingPrepId: { in: ids }, transaction: { type: 'INCOME', status: 'COMPLETED' } },
      select: { id: true, bookingPrepId: true, quotationId: true, transaction: { select: { amount: true } } },
    });
    for (const p of payments) {
      if (seenPayments.has(p.id)) continue;
      seenPayments.add(p.id);
      paidByBooking.set(p.bookingPrepId!, (paidByBooking.get(p.bookingPrepId!) || 0) + p.transaction.amount);
    }
  }
  for (const ids of chunk(quotationIds)) {
    const payments = await prisma.customerPayment.findMany({
      where: { quotationId: { in: ids }, bookingPrepId: null, transaction: { type: 'INCOME', status: 'COMPLETED' } },
      select: { id: true, quotationId: true, transaction: { select: { amount: true } } },
    });
    for (const p of payments) {
      if (seenPayments.has(p.id)) continue;
      seenPayments.add(p.id);
      paidByQuotation.set(p.quotationId!, (paidByQuotation.get(p.quotationId!) || 0) + p.transaction.amount);
    }
    const refunds = await prisma.refund.findMany({
      where: { quotationId: { in: ids }, transaction: { type: 'REFUND', status: 'COMPLETED' } },
      select: { quotationId: true, transaction: { select: { amount: true } } },
    });
    for (const r of refunds) {
      paidByQuotation.set(r.quotationId!, (paidByQuotation.get(r.quotationId!) || 0) - r.transaction.amount);
    }
  }

  // ---- Cash received / refunded during the period (by transaction date)
  const periodPaymentScope: Prisma.FinancialTransactionWhereInput =
    scope.kind === 'OWN'
      ? {
          customerPayment: {
            OR: [
              { quotation: { salesLead: ownerLead } },
              { bookingPrep: { quotation: { salesLead: ownerLead } } },
            ],
          },
        }
      : {};
  const periodRefundScope: Prisma.FinancialTransactionWhereInput =
    scope.kind === 'OWN' ? { refund: { quotation: { salesLead: ownerLead } } } : {};
  const [periodIncome, periodRefunds] = await Promise.all([
    prisma.financialTransaction.aggregate({ _sum: { amount: true }, where: { type: 'INCOME', status: 'COMPLETED', date: inRange, ...periodPaymentScope } }),
    prisma.financialTransaction.aggregate({ _sum: { amount: true }, where: { type: 'REFUND', status: 'COMPLETED', date: inRange, ...periodRefundScope } }),
  ]);

  // ---- Build booking rows
  const currencies = new Set<string>();
  const bookings: BookingRow[] = bookingsRaw.map((b) => {
    const q = b.quotation;
    currencies.add(q.currency || 'INR');
    const allTours = [...b.tours, ...q.tours];
    const cancelled = isCancelledStatus(b.status) || allTours.some((t) => isCancelledStatus(t.status));
    const collected = round2((paidByBooking.get(b.id) || 0) + (paidByQuotation.get(q.id) || 0));
    const value = round2(q.finalAmount || 0);
    const balance = cancelled ? 0 : round2(Math.max(0, value - collected));
    const activeTour = allTours.filter((t) => !isCancelledStatus(t.status)).sort((x, y) => x.startDate.getTime() - y.startDate.getTime())[0];
    const travelDate = activeTour
      ? activeTour.startDate.toLocaleDateString('en-IN', { timeZone: REPORT_TIME_ZONE, day: '2-digit', month: 'short', year: 'numeric' })
      : q.travelDates || q.salesLead.enquiry?.travelDate || '-';
    const pkg = q.salesLead.enquiry?.package?.title;
    const dest = q.destination || q.salesLead.enquiry?.destination || '';
    const destination = [dest, pkg && pkg !== dest ? pkg : ''].filter(Boolean).join(' / ') || '-';
    const exec = q.salesLead.assignedTo as PersonRef | null;
    const paymentStatus: BookingRow['paymentStatus'] = cancelled
      ? 'CANCELLED'
      : value > 0 && collected >= value - 0.5
        ? 'PAID'
        : collected > 0
          ? 'PARTIAL'
          : 'UNPAID';
    return {
      bookingRef: b.bookingRef,
      bookingDate: b.createdAt,
      customerName: customerName(b.customer),
      customerContact: [b.customer.phone, b.customer.email].filter(Boolean).join(' | '),
      destination,
      travelDate,
      executive: personName(exec),
      manager: exec?.reportingManager ? personName(exec.reportingManager) : '-',
      leadSource: q.salesLead.source || '-',
      quotationNumber: q.quotationNumber,
      value,
      collected,
      balance,
      paymentStatus,
      cancelled,
    };
  });

  // ---- Leads, conversions, performance
  const execRows = new Map<string, PerformanceRow>();
  const mgrRows = new Map<string, PerformanceRow & { members: Set<string> }>();
  const sourceRows = new Map<string, SourceRow>();

  const execRow = (p: PersonRef | null) => {
    const key = p?.id || 'UNASSIGNED';
    if (!execRows.has(key)) execRows.set(key, emptyPerf(key, personName(p), p?.employeeId || '-'));
    return execRows.get(key)!;
  };
  const mgrRow = (p: PersonRef | null) => {
    const m = p?.reportingManager || null;
    const key = m?.id || 'NO_MANAGER';
    if (!mgrRows.has(key)) mgrRows.set(key, { ...emptyPerf(key, m ? personName(m) : p ? 'No reporting manager' : 'Unassigned leads', m?.employeeId || '-'), members: new Set() });
    const row = mgrRows.get(key)!;
    if (p) row.members.add(p.id);
    return row;
  };
  const sourceRow = (s: string) => {
    const key = s || 'Unknown';
    if (!sourceRows.has(key)) sourceRows.set(key, { source: key, leadsReceived: 0, leadsConverted: 0, conversionRate: 0, bookings: 0, salesValue: 0 });
    return sourceRows.get(key)!;
  };

  const leadRows: LeadRow[] = [];
  const conversions: ConversionRow[] = [];
  let leadsConverted = 0;

  for (const lead of leads) {
    const exec = lead.assignedTo as PersonRef | null;
    const booked = lead.quotations
      .filter((q) => q.bookingPrep)
      .sort((a, b) => a.bookingPrep!.createdAt.getTime() - b.bookingPrep!.createdAt.getTime());
    const converted = lead.status === 'WON' || isWonStage(lead.pipelineStage?.name) || booked.length > 0;
    if (converted) leadsConverted++;

    for (const row of [execRow(exec), mgrRow(exec)]) {
      row.leadsReceived++;
      if (converted) row.leadsConverted++;
    }
    const src = sourceRow(lead.source);
    src.leadsReceived++;
    if (converted) src.leadsConverted++;

    leadRows.push({
      createdAt: lead.createdAt,
      title: lead.title,
      customerName: customerName(lead.customer),
      customerContact: [lead.customer.phone, lead.customer.email].filter(Boolean).join(' | '),
      source: lead.source || '-',
      executive: personName(exec),
      status: lead.pipelineStage?.name || lead.status,
      converted,
    });

    if (converted) {
      const first = booked[0];
      const wonQuote = first || lead.quotations.slice().sort((a, b) => b.finalAmount - a.finalAmount)[0];
      conversions.push({
        leadCreatedAt: lead.createdAt,
        customerName: customerName(lead.customer),
        source: lead.source || '-',
        executive: personName(exec),
        quotationNumber: wonQuote?.quotationNumber || '-',
        bookingRef: first?.bookingPrep?.bookingRef || '-',
        bookingDate: first?.bookingPrep?.createdAt || null,
        daysToConvert: first?.bookingPrep ? Math.max(0, Math.round((first.bookingPrep.createdAt.getTime() - lead.createdAt.getTime()) / 86400000)) : null,
        value: round2(booked.filter((q) => !isCancelledStatus(q.bookingPrep!.status)).reduce((s, q) => s + (q.finalAmount || 0), 0)),
      });
    }
  }

  let totalSalesValue = 0;
  let totalCollected = 0;
  let pendingAmount = 0;
  let cancelledValue = 0;
  let bookingsCancelled = 0;
  bookingsRaw.forEach((b, i) => {
    const row = bookings[i];
    const exec = b.quotation.salesLead.assignedTo as PersonRef | null;
    const targets = [execRow(exec), mgrRow(exec)];
    const src = sourceRow(b.quotation.salesLead.source);
    if (row.cancelled) {
      bookingsCancelled++;
      cancelledValue += row.value;
      for (const t of targets) t.cancelledBookings++;
      return;
    }
    totalSalesValue += row.value;
    totalCollected += row.collected;
    pendingAmount += row.balance;
    for (const t of targets) {
      t.bookings++;
      t.salesValue += row.value;
      t.collected += row.collected;
      t.pending += row.balance;
    }
    src.bookings++;
    src.salesValue += row.value;
  });

  const managers = finalizePerf(new Map([...mgrRows].map(([k, v]) => [k, { ...v, teamSize: v.members.size }]))).map((r: any) => {
    const { members, ...rest } = r;
    void members;
    return rest as PerformanceRow;
  });

  const sources = [...sourceRows.values()]
    .map((s) => ({ ...s, salesValue: round2(s.salesValue), conversionRate: s.leadsReceived ? round2((s.leadsConverted / s.leadsReceived) * 100) : 0 }))
    .sort((a, b) => b.leadsReceived - a.leadsReceived || b.salesValue - a.salesValue);

  const bookingsConfirmed = bookings.length - bookingsCancelled;
  return {
    range,
    scope,
    generatedAt: new Date(),
    currency: currencies.size === 1 ? [...currencies][0] : currencies.size === 0 ? 'INR' : 'MIXED',
    summary: {
      enquiriesReceived,
      leadsReceived: leads.length,
      leadsConverted,
      conversionRate: leads.length ? round2((leadsConverted / leads.length) * 100) : 0,
      bookingsTotal: bookings.length,
      bookingsConfirmed,
      bookingsCancelled,
      totalSalesValue: round2(totalSalesValue),
      totalCollected: round2(totalCollected),
      pendingAmount: round2(pendingAmount),
      cancelledValue: round2(cancelledValue),
      paymentsReceivedInPeriod: round2(periodIncome._sum.amount || 0),
      refundsInPeriod: round2(periodRefunds._sum.amount || 0),
      averageBookingValue: bookingsConfirmed ? round2(totalSalesValue / bookingsConfirmed) : 0,
    },
    executives: finalizePerf(execRows),
    managers,
    sources,
    bookings,
    leads: leadRows,
    conversions,
  };
}
