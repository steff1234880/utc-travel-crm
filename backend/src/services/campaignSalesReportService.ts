/**
 * Campaign Sales Report (Admin / CEO / Super Admin): one read-only data set used by the page, the Excel file and
 * the PDF, so all three always show the same records for the same date and campaign filters.
 *
 * Definitions are the ones of the existing Sales Report (salesReportService):
 *   - Enquiries and leads count when created in the period; bookings count when created in the period
 *   - Sales value / collected / pending cover non-cancelled bookings created in the period
 *   - Dates are IST calendar days
 * One difference: a lead counts as converted only when it has a booking. A lead marked Won without one is
 * "Not Converted" here; its lead status still shows Won.
 *
 * Records: every enquiry and lead created in the period, plus older leads whose booking was created in the period.
 * A lead with several bookings in the period has one record per booking.
 *
 * There is no campaign column in the database. The campaign is read from what the CRM stored when the lead came in
 * (see deriveCampaign). The enquiry destination is never used as a campaign name because it is not reliable.
 */
import { Prisma } from '@prisma/client';
import prisma from '../utils/prisma';
import { CONNECTOR_LEADGEN_TYPE } from './metaLeadAdsService';
import {
  PerformanceRow, PersonRef, REPORT_TIME_ZONE, ReportRange,
  chunk, customerName, emptyPerf, finalizePerf, isCancelledStatus, personName, personSelect, round2,
} from './salesReportService';

export const NOT_AVAILABLE = 'Not available';
/** Filter value for records that have no campaign stored. */
export const NO_CAMPAIGN = '__none__';
export const NO_CAMPAIGN_LABEL = 'No campaign recorded';
const ALL_CAMPAIGNS_LABEL = 'All Campaigns';

// --------------------------------------------------------------------------- Campaign name

const cleanName = (value: unknown): string | null => {
  const name = typeof value === 'string' || typeof value === 'number' ? String(value).replace(/\s+/g, ' ').trim() : '';
  // "Meta Ad" / "Organic" are what the WhatsApp attribution stores when no campaign is known
  return !name || /^(meta ad|organic)$/i.test(name) ? null : name;
};

const campaignKey = (name: string | null) => (name ? name.toLowerCase() : NO_CAMPAIGN);

interface MetaRow { type: string; externalId: string | null; rawPayload: unknown }

/** Lead details held by a META_LEADGEN row. `connector_details` is only trusted on rows made by the connector endpoint. */
function metaRowDetails(row: MetaRow): any {
  const payload = (row.rawPayload || {}) as any;
  return row.type === CONNECTOR_LEADGEN_TYPE ? payload.connector_details : payload.graph_details;
}

const campaignIdFromMetaRow = (row: MetaRow): string | null => cleanName(metaRowDetails(row)?.campaign_id);

/** Label of a campaign that is only known by its ID. */
const idLabel = (id: string) => `Campaign #${id}`;

function campaignFromMetaRow(row: MetaRow): string | null {
  const id = campaignIdFromMetaRow(row);
  return cleanName(metaRowDetails(row)?.campaign_name) || (id ? idLabel(id) : null);
}

export interface CampaignInput {
  source?: string | null;
  message?: string | null;
  requirementNotes?: string | null;
  metaRows?: MetaRow[];
}

/** Campaign name stored with a lead, or null when none was recorded. */
export function deriveCampaign(input: CampaignInput): string | null {
  // 1. Original Facebook / Instagram lead
  for (const row of input.metaRows || []) {
    const name = campaignFromMetaRow(row);
    if (name) return name;
  }
  // 2. Lead details the CRM wrote into the enquiry message. Customer answers follow "Form Answers:" and are ignored.
  const message = input.message || '';
  if (/^Meta Lead ID: /m.test(message)) {
    const header = message.split(/^Form Answers: /m)[0];
    const name = cleanName(/^Campaign: (.+)$/m.exec(header)?.[1]);
    if (name) return name;
    const id = cleanName(/^Campaign ID: (.+)$/m.exec(header)?.[1]);
    if (id) return `Campaign #${id}`;
  }
  // 3. WhatsApp ad attribution and campaign forms, kept in the lead source
  const tagged = cleanName(/^(?:WhatsApp|Campaign Form) - (.+)$/i.exec((input.source || '').trim())?.[1]);
  if (tagged) return tagged;
  // 4. WhatsApp ad attribution, kept in the lead requirements
  return cleanName(/^Meta Campaign Attribution: (.+)$/m.exec(input.requirementNotes || '')?.[1]);
}

/**
 * Meta campaign ID stored with a lead. Leads of one campaign can carry different names (renamed campaign, shortened
 * WhatsApp name) or only the ID, so the ID is what ties them together. Same trusted places as deriveCampaign.
 */
export function deriveCampaignId(input: CampaignInput): { id: string; fromLeadForm: boolean } | null {
  for (const row of input.metaRows || []) {
    const id = campaignIdFromMetaRow(row);
    if (id) return { id, fromLeadForm: true };
  }
  const message = input.message || '';
  if (/^Meta Lead ID: /m.test(message)) {
    const id = cleanName(/^Campaign ID: (.+)$/m.exec(message.split(/^Form Answers: /m)[0])?.[1]);
    if (id) return { id, fromLeadForm: true };
  }
  const notes = input.requirementNotes || '';
  const id = /^Meta Campaign Attribution: /.test(notes) ? cleanName(/^Campaign ID: (.+)$/m.exec(notes)?.[1]) : null;
  return id ? { id, fromLeadForm: false } : null;
}

export type CampaignFilter = { kind: 'ALL' } | { kind: 'ONE'; key: string; label: string };

export function parseCampaignFilter(raw: unknown): { ok: true; filter: CampaignFilter } | { ok: false; error: string } {
  if (raw === undefined || raw === '') return { ok: true, filter: { kind: 'ALL' } };
  if (typeof raw !== 'string' || raw.length > 500) return { ok: false, error: 'Invalid campaign.' };
  if (raw === NO_CAMPAIGN) return { ok: true, filter: { kind: 'ONE', key: NO_CAMPAIGN, label: NO_CAMPAIGN_LABEL } };
  const label = raw.replace(/\s+/g, ' ').trim();
  if (!label) return { ok: false, error: 'Invalid campaign.' };
  return { ok: true, filter: { kind: 'ONE', key: campaignKey(label), label } };
}

// --------------------------------------------------------------------------- Report types

export interface CampaignPayment {
  kind: 'PAYMENT' | 'REFUND';
  date: Date;
  amount: number;
  method: string | null;
  reference: string;
}

export interface CampaignReportRow {
  campaignKey: string;
  campaign: string | null;
  reference: string | null;
  enquiryDate: Date;
  customerName: string;
  phone: string | null;
  leadSource: string | null;
  executive: string;
  manager: string | null;
  leadStatus: string;
  destination: string | null;
  booking: { ref: string; date: Date; cancelled: boolean; quotationNumber: string; travelDate: string | null; currency: string } | null;
  /** Set when the lead is booked, but not in this period. Those amounts are not part of this report. */
  bookedOutsidePeriod: { ref: string; date: Date } | null;
  bookingAmount: number | null;
  collected: number | null;
  balance: number | null;
  payments: CampaignPayment[];
  paymentStatus: string | null;
  converted: boolean;
}

export interface CampaignSummaryRow {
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
  cancelledValue: number;
}

export interface CampaignSalesReport {
  range: ReportRange;
  filter: CampaignFilter;
  campaignLabel: string;
  generatedAt: Date;
  currency: string;
  /** Campaigns with records in the period, ignoring the campaign filter (options for the page). */
  availableCampaigns: Array<{ value: string; label: string }>;
  totals: Omit<CampaignSummaryRow, 'key' | 'campaign'>;
  campaigns: CampaignSummaryRow[];
  executives: PerformanceRow[];
  managers: PerformanceRow[];
  rows: CampaignReportRow[];
}

// --------------------------------------------------------------------------- Queries

const customerSelect = { firstName: true, lastName: true, phone: true, whatsappNumber: true } satisfies Prisma.CustomerSelect;

const enquirySelect = {
  id: true, referenceNumber: true, source: true, status: true, createdAt: true, message: true, destination: true, travelDate: true,
  package: { select: { title: true } },
  customer: { select: customerSelect },
  metaMessages: { where: { platform: 'META_LEADGEN' }, select: { type: true, externalId: true, rawPayload: true } },
} satisfies Prisma.EnquirySelect;

const tourSelect = { select: { status: true, startDate: true } } as const;

const leadSelect = {
  id: true, source: true, status: true, createdAt: true,
  pipelineStage: { select: { name: true } },
  assignedTo: { select: personSelect },
  customer: { select: customerSelect },
  requirements: { select: { notes: true } },
  enquiry: { select: enquirySelect },
  quotations: {
    orderBy: { createdAt: 'asc' },
    select: {
      id: true, quotationNumber: true, finalAmount: true, currency: true, destination: true, travelDates: true,
      tours: tourSelect,
      bookingPrep: { select: { id: true, bookingRef: true, status: true, createdAt: true, tours: tourSelect } },
    },
  },
} satisfies Prisma.SalesLeadSelect;

type LeadRecord = Prisma.SalesLeadGetPayload<{ select: typeof leadSelect }>;
type EnquiryRecord = Prisma.EnquiryGetPayload<{ select: typeof enquirySelect }>;
type QuotationRecord = LeadRecord['quotations'][number];

/** Completed payments and refunds per quotation, linked the same way as in the existing Sales Report. */
async function loadPayments(quotations: QuotationRecord[]): Promise<Map<string, CampaignPayment[]>> {
  const byQuotation = new Map<string, CampaignPayment[]>();
  const add = (quotationId: string, payment: CampaignPayment) => {
    const list = byQuotation.get(quotationId);
    if (list) list.push(payment);
    else byQuotation.set(quotationId, [payment]);
  };
  const txSelect = { select: { amount: true, date: true, paymentMethod: true, referenceNumber: true } } as const;
  const toPayment = (kind: CampaignPayment['kind'], t: { amount: number; date: Date; paymentMethod: string | null; referenceNumber: string }): CampaignPayment => ({
    kind, amount: t.amount, date: t.date, method: t.paymentMethod, reference: t.referenceNumber,
  });
  const quotationOfBooking = new Map(quotations.filter((q) => q.bookingPrep).map((q) => [q.bookingPrep!.id, q.id]));

  for (const ids of chunk([...quotationOfBooking.keys()])) {
    const rows = await prisma.customerPayment.findMany({
      where: { bookingPrepId: { in: ids }, transaction: { type: 'INCOME', status: 'COMPLETED' } },
      select: { bookingPrepId: true, transaction: txSelect },
    });
    rows.forEach((p) => add(quotationOfBooking.get(p.bookingPrepId!)!, toPayment('PAYMENT', p.transaction)));
  }
  for (const ids of chunk(quotations.map((q) => q.id))) {
    const [payments, refunds] = await Promise.all([
      prisma.customerPayment.findMany({
        where: { quotationId: { in: ids }, bookingPrepId: null, transaction: { type: 'INCOME', status: 'COMPLETED' } },
        select: { quotationId: true, transaction: txSelect },
      }),
      prisma.refund.findMany({
        where: { quotationId: { in: ids }, transaction: { type: 'REFUND', status: 'COMPLETED' } },
        select: { quotationId: true, transaction: txSelect },
      }),
    ]);
    payments.forEach((p) => add(p.quotationId!, toPayment('PAYMENT', p.transaction)));
    refunds.forEach((r) => add(r.quotationId!, toPayment('REFUND', r.transaction)));
  }
  for (const list of byQuotation.values()) list.sort((a, b) => a.date.getTime() - b.date.getTime());
  return byQuotation;
}

/**
 * Campaigns for webhook leads imported before the full lead was stored: the same Meta lead may also have arrived
 * through the connector, whose copy is not linked to the enquiry.
 */
async function loadConnectorCampaigns(enquiries: EnquiryRecord[]): Promise<Map<string, { name: string; id: string | null }>> {
  const enquiryByExternalId = new Map<string, string>();
  for (const e of enquiries) {
    for (const m of e.metaMessages) {
      if (m.type !== CONNECTOR_LEADGEN_TYPE && m.externalId) enquiryByExternalId.set(`connector:${m.externalId}`, e.id);
    }
  }
  const result = new Map<string, { name: string; id: string | null }>();
  for (const ids of chunk([...enquiryByExternalId.keys()])) {
    const copies = await prisma.metaMessage.findMany({
      where: { platform: 'META_LEADGEN', type: CONNECTOR_LEADGEN_TYPE, externalId: { in: ids } },
      select: { type: true, externalId: true, rawPayload: true },
    });
    for (const copy of copies) {
      const name = campaignFromMetaRow(copy);
      if (name) result.set(enquiryByExternalId.get(copy.externalId!)!, { name, id: campaignIdFromMetaRow(copy) });
    }
  }
  return result;
}

const formatDay = (d: Date) => d.toLocaleDateString('en-IN', { timeZone: REPORT_TIME_ZONE, day: '2-digit', month: 'short', year: 'numeric' });

// --------------------------------------------------------------------------- Report

export async function buildCampaignSalesReport(range: ReportRange, filter: CampaignFilter): Promise<CampaignSalesReport> {
  const inRange = { gte: range.start, lte: range.end };
  const isInRange = (d: Date) => d >= range.start && d <= range.end;
  const isActiveLead = (l: { status: string }) => !['ARCHIVED', 'DELETED'].includes(l.status);

  const [allLeads, allLooseEnquiries] = await Promise.all([
    prisma.salesLead.findMany({
      where: {
        OR: [
          { createdAt: inRange, status: { notIn: ['ARCHIVED', 'DELETED'] } },
          { enquiry: { createdAt: inRange } },
          { quotations: { some: { bookingPrep: { createdAt: inRange } } } },
        ],
      },
      select: leadSelect,
    }),
    prisma.enquiry.findMany({
      where: { createdAt: inRange, salesLead: null },
      select: { ...enquirySelect, assignments: { orderBy: { assignedAt: 'desc' }, take: 1, select: { employee: { select: personSelect } } } },
    }),
  ]);

  // ---- Campaign of each record, then the campaign filter
  type CampaignId = ReturnType<typeof deriveCampaignId>;
  const campaignOf = (enquiry: EnquiryRecord | null, lead?: LeadRecord): { campaign: string | null; campaignId: CampaignId } => {
    const input = { source: enquiry?.source, message: enquiry?.message, metaRows: enquiry?.metaMessages, requirementNotes: lead?.requirements?.notes };
    return { campaign: deriveCampaign(input) || (lead ? deriveCampaign({ source: lead.source }) : null), campaignId: deriveCampaignId(input) };
  };

  type Tagged = { campaign: string | null; campaignId: CampaignId; enquiry: EnquiryRecord | null; lead: LeadRecord | null; looseExec: PersonRef | null };
  const tagged: Tagged[] = [
    ...allLeads.map((lead) => ({ ...campaignOf(lead.enquiry, lead), enquiry: lead.enquiry, lead, looseExec: null })),
    ...allLooseEnquiries.map((e) => ({ ...campaignOf(e), enquiry: e as EnquiryRecord, lead: null, looseExec: (e.assignments[0]?.employee as PersonRef) || null })),
  ];
  const missing = tagged.filter((t) => !t.campaign && t.enquiry);
  const connectorCampaigns = await loadConnectorCampaigns(missing.map((t) => t.enquiry!));
  for (const t of missing) {
    const copy = connectorCampaigns.get(t.enquiry!.id);
    if (!copy) continue;
    t.campaign = copy.name;
    t.campaignId = copy.id ? { id: copy.id, fromLeadForm: true } : null;
  }

  const dateOf = (t: Tagged) => t.enquiry?.createdAt || t.lead!.createdAt;
  tagged.sort((a, b) => dateOf(a).getTime() - dateOf(b).getTime());

  // Leads with the same Meta campaign ID belong together: all of them get the newest name stored for that ID,
  // preferring the full name from a lead form over the shortened one from WhatsApp.
  const nameOfId = new Map<string, { name: string; fromLeadForm: boolean }>();
  const currentName = new Map<string, string>(); // replaced name -> name now used, so a filter with the old name still works
  for (const { campaign, campaignId } of tagged) {
    if (!campaign || !campaignId || campaign === idLabel(campaignId.id)) continue;
    if (campaignId.fromLeadForm || !nameOfId.get(campaignId.id)?.fromLeadForm) nameOfId.set(campaignId.id, { name: campaign, fromLeadForm: campaignId.fromLeadForm });
  }
  for (const t of tagged) {
    const known = t.campaignId && nameOfId.get(t.campaignId.id)?.name;
    if (!known || known === t.campaign) continue;
    if (t.campaign) currentName.set(campaignKey(t.campaign), known);
    t.campaign = known;
  }

  // The same campaign may be stored with different capitals: the first spelling is used for all of them
  const labels = new Map<string, string>();
  for (const t of tagged) if (!labels.has(campaignKey(t.campaign))) labels.set(campaignKey(t.campaign), t.campaign || NO_CAMPAIGN_LABEL);
  const availableCampaigns = [...labels]
    .map(([key, label]) => ({ value: key === NO_CAMPAIGN ? NO_CAMPAIGN : label, label }))
    .sort((a, b) => Number(a.value === NO_CAMPAIGN) - Number(b.value === NO_CAMPAIGN) || a.label.localeCompare(b.label));

  const newName = filter.kind === 'ONE' && !labels.has(filter.key) ? currentName.get(filter.key) : undefined;
  const selectedKey = filter.kind === 'ALL' ? '' : newName ? campaignKey(newName) : filter.key;
  const selected = filter.kind === 'ALL' ? tagged : tagged.filter((t) => campaignKey(t.campaign) === selectedKey);

  // ---- Payments of the bookings in the period, and of leads that have no booking yet (advance payments)
  const payments = await loadPayments(
    selected.flatMap(({ lead }) => {
      if (!lead) return [];
      const booked = lead.quotations.filter((q) => q.bookingPrep);
      return booked.length ? booked.filter((q) => isInRange(q.bookingPrep!.createdAt)) : lead.quotations;
    })
  );

  // ---- Records and totals
  const campaignRows = new Map<string, CampaignSummaryRow>();
  const execRows = new Map<string, PerformanceRow>();
  const mgrRows = new Map<string, PerformanceRow>();
  const teams = new Map<string, Set<string>>();
  const currencies = new Set<string>();
  const rows: CampaignReportRow[] = [];

  const perfRow = (map: Map<string, PerformanceRow>, key: string, name: string, code: string) => {
    if (!map.has(key)) map.set(key, emptyPerf(key, name, code));
    return map.get(key)!;
  };
  /** The executive's and the manager's performance rows (same grouping as the existing Sales Report). */
  const perfOf = (exec: PersonRef | null) => {
    const mgr = exec?.reportingManager || null;
    const mgrKey = mgr?.id || 'NO_MANAGER';
    if (!teams.has(mgrKey)) teams.set(mgrKey, new Set());
    if (exec) teams.get(mgrKey)!.add(exec.id);
    return [
      perfRow(execRows, exec?.id || 'UNASSIGNED', personName(exec), exec?.employeeId || ''),
      perfRow(mgrRows, mgrKey, mgr ? personName(mgr) : 'No manager recorded', mgr?.employeeId || ''),
    ];
  };

  for (const t of selected) {
    const { lead, enquiry } = t;
    const key = campaignKey(t.campaign);
    if (!campaignRows.has(key)) {
      campaignRows.set(key, {
        key, campaign: labels.get(key)!, enquiries: 0, leads: 0, converted: 0, conversionRate: 0, bookings: 0,
        cancelledBookings: 0, salesValue: 0, collected: 0, pending: 0, cancelledValue: 0,
      });
    }
    const campaign = campaignRows.get(key)!;
    const exec = (lead ? lead.assignedTo : t.looseExec) as PersonRef | null;
    const booked = (lead?.quotations || [])
      .filter((q) => q.bookingPrep)
      .sort((a, b) => a.bookingPrep!.createdAt.getTime() - b.bookingPrep!.createdAt.getTime());
    const inPeriod = booked.filter((q) => isInRange(q.bookingPrep!.createdAt));
    const converted = booked.length > 0;

    if (enquiry && isInRange(enquiry.createdAt)) campaign.enquiries++;
    if (lead && isActiveLead(lead) && isInRange(lead.createdAt)) {
      campaign.leads++;
      if (converted) campaign.converted++;
      for (const p of perfOf(exec)) {
        p.leadsReceived++;
        if (converted) p.leadsConverted++;
      }
    }

    const customer = enquiry?.customer || lead!.customer;
    const pkg = enquiry?.package?.title;
    const place = (dest: string | null | undefined) => [dest, pkg && pkg !== dest ? pkg : null].filter(Boolean).join(' / ') || null;
    const base = {
      campaignKey: key,
      campaign: t.campaign ? labels.get(key)! : null,
      reference: enquiry?.referenceNumber || null,
      enquiryDate: dateOf(t),
      customerName: customerName(customer),
      phone: customer.phone || customer.whatsappNumber || null,
      leadSource: enquiry?.source || lead?.source || null,
      executive: personName(exec),
      manager: exec?.reportingManager ? personName(exec.reportingManager) : null,
      leadStatus: lead ? (lead.status === 'WON' ? 'Won' : (isActiveLead(lead) && lead.pipelineStage?.name) || lead.status) : enquiry!.status,
      converted,
    };

    if (inPeriod.length === 0) {
      const advance = booked.length ? [] : (lead?.quotations || []).flatMap((q) => payments.get(q.id) || []);
      const outside = booked[0]?.bookingPrep;
      rows.push({
        ...base,
        destination: place(enquiry?.destination),
        booking: null,
        bookedOutsidePeriod: outside ? { ref: outside.bookingRef, date: outside.createdAt } : null,
        bookingAmount: null, collected: null, balance: null,
        payments: advance,
        paymentStatus: advance.length ? 'Paid without booking' : null,
      });
      continue;
    }

    for (const q of inPeriod) {
      const b = q.bookingPrep!;
      const tours = [...b.tours, ...q.tours];
      const cancelled = isCancelledStatus(b.status) || tours.some((x) => isCancelledStatus(x.status));
      const list = payments.get(q.id) || [];
      const collected = round2(list.reduce((s, p) => s + (p.kind === 'REFUND' ? -p.amount : p.amount), 0));
      const value = round2(q.finalAmount || 0);
      const balance = cancelled ? 0 : round2(Math.max(0, value - collected));
      const tour = tours.filter((x) => !isCancelledStatus(x.status)).sort((x, y) => x.startDate.getTime() - y.startDate.getTime())[0];
      currencies.add(q.currency || 'INR');

      const perf = perfOf(exec);
      if (cancelled) {
        campaign.cancelledBookings++;
        campaign.cancelledValue += value;
        for (const p of perf) p.cancelledBookings++;
      } else {
        campaign.bookings++;
        campaign.salesValue += value;
        campaign.collected += collected;
        campaign.pending += balance;
        for (const p of perf) {
          p.bookings++;
          p.salesValue += value;
          p.collected += collected;
          p.pending += balance;
        }
      }
      rows.push({
        ...base,
        destination: place(q.destination || enquiry?.destination),
        booking: {
          ref: b.bookingRef, date: b.createdAt, cancelled, quotationNumber: q.quotationNumber, currency: q.currency || 'INR',
          travelDate: tour ? formatDay(tour.startDate) : q.travelDates || enquiry?.travelDate || null,
        },
        bookedOutsidePeriod: null,
        bookingAmount: value,
        collected,
        balance,
        payments: list,
        paymentStatus: cancelled ? 'Booking cancelled' : value > 0 && collected >= value - 0.5 ? 'Paid' : collected > 0 ? 'Partly paid' : 'Unpaid',
      });
    }
  }

  const finish = <T extends Omit<CampaignSummaryRow, 'key' | 'campaign'>>(c: T): T => ({
    ...c,
    salesValue: round2(c.salesValue), collected: round2(c.collected), pending: round2(c.pending), cancelledValue: round2(c.cancelledValue),
    conversionRate: c.leads ? round2((c.converted / c.leads) * 100) : 0,
  });
  const campaigns = [...campaignRows.values()].map(finish).sort((a, b) =>
    Number(a.key === NO_CAMPAIGN) - Number(b.key === NO_CAMPAIGN) || b.salesValue - a.salesValue || b.leads - a.leads || a.campaign.localeCompare(b.campaign));
  const totals: CampaignSalesReport['totals'] = {
    enquiries: 0, leads: 0, converted: 0, conversionRate: 0, bookings: 0, cancelledBookings: 0, salesValue: 0, collected: 0, pending: 0, cancelledValue: 0,
  };
  for (const c of campaigns) for (const k of Object.keys(totals) as Array<keyof typeof totals>) totals[k] += c[k];

  // Records are listed campaign by campaign, oldest enquiry first
  const order = new Map(campaigns.map((c, i) => [c.key, i]));
  rows.sort((a, b) => order.get(a.campaignKey)! - order.get(b.campaignKey)! || a.enquiryDate.getTime() - b.enquiryDate.getTime());

  return {
    range,
    filter,
    campaignLabel: filter.kind === 'ALL' ? ALL_CAMPAIGNS_LABEL : labels.get(selectedKey) || filter.label,
    generatedAt: new Date(),
    currency: currencies.size === 1 ? [...currencies][0] : currencies.size === 0 ? 'INR' : 'MIXED',
    availableCampaigns,
    totals: finish(totals),
    campaigns,
    executives: finalizePerf(execRows),
    managers: finalizePerf(mgrRows).map((m) => ({ ...m, teamSize: teams.get(m.key)?.size || 0 })),
    rows,
  };
}

// --------------------------------------------------------------------------- Shared wording

const formatAmount = (n: number) => n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** One line per completed payment or refund. */
export function paymentLines(row: CampaignReportRow): string[] {
  if (!row.payments.length) return [row.booking ? 'No payments recorded' : NOT_AVAILABLE];
  return row.payments.map((p) =>
    `${formatDay(p.date)}: ${p.kind === 'REFUND' ? 'Refund ' : ''}${formatAmount(p.amount)} (${[p.method, p.reference].filter(Boolean).join(', ')})`);
}

/** Text for a record without a booking in the period. */
export function noBookingText(row: CampaignReportRow): string {
  return row.bookedOutsidePeriod ? `Booked outside this period: ${row.bookedOutsidePeriod.ref} (${formatDay(row.bookedOutsidePeriod.date)})` : 'No booking';
}

export const conversionText = (row: CampaignReportRow) => (row.converted ? 'Converted' : 'Not Converted');

export const MIXED_CURRENCY_NOTE = 'Bookings in this report use more than one currency. Totals add the amounts without converting them.';
export const REPORT_NOTES = [
  'Enquiries, leads and bookings are counted when created in the period (IST). Bookings from earlier leads are included with their original enquiry date.',
  'A lead is converted when it has a booking; every lead without a booking is Not Converted. Sales value, collected and pending amounts cover bookings that are not cancelled.',
  'Collected = completed payments linked to the booking or its quotation, less completed refunds.',
  `"${NO_CAMPAIGN_LABEL}" means the CRM has no campaign stored for the lead.`,
];
