// Payments report for the Payments management page (Admin / Manager). Pure functions: the service loads the rows
// for the date range and this module validates the query, filters, totals and pages them.
//
// Money conventions (revenue.ts moneyOf, shared with Statistics): received money is `paid` rows with amount > 0;
// refunds are separate negative `refunded` rows (older sample rows: `paid`, type `refund`, positive). Net = received − refunded. `pending` / `failed` rows are listed but never counted as money.
// Older records (e.g. the sample data) mark a refunded payment itself as `refunded` with a positive amount: that is
// money received and then returned, so it counts in both received and refunded (net 0) and is listed as a refund.

import { toCents } from './money';
import { moneyOf } from './revenue';

export type ReportQuery = {
  from: Date;
  to: Date; // exclusive
  status: string | null;
  method: string | null;
  provider: 'stripe' | 'manual' | null;
  kind: 'payments' | 'refunds' | null;
  search: string;
  page: number;
  pageSize: number;
};

export type ReportRow = {
  id: string;
  paidAt: string | null;
  amountCents: number;
  status: string;
  method: string | null;
  type: string | null;
  provider: 'stripe' | 'manual';
  customerId: string | null;
  customerName: string;
  appointmentId: string | null;
  reference: string | null;
  card: string | null;
  receiptUrl: string | null;
  feeCents: number | null;
  refundOfPaymentId: string | null;
  notes: string | null;
};

export type ReportTotals = { receivedCents: number; refundedCents: number; netCents: number; feesCents: number; payments: number; refunds: number; rows: number };

export class ReportQueryError extends Error {
  constructor(message: string) {
    super(message);
  }
}

const MAX_RANGE_DAYS = 400;
const STATUS = ['paid', 'refunded', 'pending', 'failed'];
const METHODS = ['cash', 'card', 'onlineCard', 'bankTransfer', 'mobilePayment', 'other'];

const asDate = (v: any, what: string) => {
  const d = new Date(String(v || ''));
  if (!v || Number.isNaN(d.getTime())) throw new ReportQueryError(`Choose a valid ${what} date.`);
  return d;
};

/** Validates the page's request. Dates are instants (the page converts the salon's local days). */
export function parseReportQuery(input: any, { maxPageSize = 100 } = {}): ReportQuery {
  const from = asDate(input?.from, 'start');
  const to = asDate(input?.to, 'end');
  if (to.getTime() <= from.getTime()) throw new ReportQueryError('The end date must be after the start date.');
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * 86400000) throw new ReportQueryError(`Choose a range of at most ${MAX_RANGE_DAYS} days.`);
  const status = STATUS.includes(input?.status) ? input.status : null;
  const method = METHODS.includes(input?.method) ? input.method : null;
  const provider = input?.provider === 'stripe' || input?.provider === 'manual' ? input.provider : null;
  const kind = input?.kind === 'payments' || input?.kind === 'refunds' ? input.kind : null;
  const search = String(input?.search || '').trim().slice(0, 80);
  const page = Math.max(1, Math.floor(Number(input?.page) || 1));
  const pageSize = Math.min(maxPageSize, Math.max(1, Math.floor(Number(input?.pageSize) || 25)));
  return { from, to, status, method, provider, kind, search, page, pageSize };
}

const cents = (amount: any) => {
  try {
    return toCents(String(amount ?? 0));
  } catch {
    return Math.round(Number(amount || 0) * 100);
  }
};
/** A refund row (negative amount, or type refund in older sample rows) or a refunded payment (older records). */
export const isRefund = (r: { status: string; amountCents: number; type?: string | null }) =>
  r.amountCents < 0 || r.status === 'refunded' || r.type === 'refund';

const s = (v: any) => (v === undefined || v === null || v === '' ? null : String(v));

/** One payments row (plus the customer's display name) in the page's shape. Never includes more than brand + last 4. */
export function toReportRow(p: any, customerName: string): ReportRow {
  return {
    id: String(p.id),
    paidAt: p.paymentDate ? new Date(p.paymentDate).toISOString() : p.createdAt ? new Date(p.createdAt).toISOString() : null,
    amountCents: cents(p.amount),
    status: String(p.status || ''),
    method: s(p.paymentMethod),
    type: s(p.paymentType),
    provider: p.paymentProvider === 'stripe' ? 'stripe' : 'manual',
    customerId: s(p.customerId),
    customerName,
    appointmentId: s(p.appointmentId),
    reference: s(p.transactionReference),
    card: p.cardLast4 ? `${p.cardBrand || 'card'} •••• ${p.cardLast4}` : null,
    receiptUrl: s(p.receiptUrl),
    feeCents: p.processingFee === null || p.processingFee === undefined || p.processingFee === '' ? null : cents(p.processingFee),
    refundOfPaymentId: s(p.refundOfPaymentId),
    notes: s(p.notes),
  };
}

/** Filters that the database query did not apply (provider, kind, free-text search), newest first. */
export function filterRows(rows: ReportRow[], q: Pick<ReportQuery, 'status' | 'method' | 'provider' | 'kind' | 'search'>, customerSearch?: (row: ReportRow) => boolean): ReportRow[] {
  const needle = q.search.toLowerCase();
  return rows
    .filter((r) => !q.status || r.status === q.status)
    .filter((r) => !q.method || r.method === q.method)
    .filter((r) => !q.provider || r.provider === q.provider)
    .filter((r) => !q.kind || (q.kind === 'refunds' ? isRefund(r) : !isRefund(r)))
    .filter((r) => {
      if (!needle) return true;
      if (r.customerName.toLowerCase().includes(needle)) return true;
      if ((r.reference || '').toLowerCase().includes(needle)) return true;
      if ((r.card || '').toLowerCase().includes(needle)) return true;
      if ((r.notes || '').toLowerCase().includes(needle)) return true;
      if (r.id === q.search || r.appointmentId === q.search) return true;
      return customerSearch ? customerSearch(r) : false;
    })
    .sort((a, b) => (b.paidAt || '').localeCompare(a.paidAt || '') || b.id.localeCompare(a.id));
}

/** Money totals over every filtered row (not just the page). */
export function totalsOf(rows: ReportRow[]): ReportTotals {
  let receivedCents = 0;
  let refundedCents = 0;
  let feesCents = 0;
  let payments = 0;
  let refunds = 0;
  for (const r of rows) {
    // Same money rule as Statistics (revenue.ts moneyOf).
    const m = moneyOf(r);
    if (m.receivedCents) {
      receivedCents += m.receivedCents;
      payments += 1;
      if (r.status === 'paid' && r.feeCents) feesCents += r.feeCents;
    }
    if (r.type === 'dispute' && r.feeCents) feesCents += r.feeCents; // Stripe's dispute fee
    if (m.refundedCents) {
      refundedCents += m.refundedCents;
      refunds += 1;
    }
  }
  return { receivedCents, refundedCents, netCents: receivedCents - refundedCents, feesCents, payments, refunds, rows: rows.length };
}

export function pageOf<T>(rows: T[], page: number, pageSize: number) {
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const current = Math.min(page, pages);
  return { rows: rows.slice((current - 1) * pageSize, current * pageSize), page: current, pages, total: rows.length };
}
