// Revenue breakdown for Statistics → Earnings (Admin / Manager). Pure functions: the service loads the payments of
// the range (plus the originals that refunds point to) and this module classifies and sums them.
//
// One money rule, shared with the Payments overview (report.ts):
//   pending / failed / anything else            -> no money
//   type 'refund', or a negative amount          -> money returned (|amount|); status 'paid' (older sample rows,
//                                                   positive) or 'refunded' (Stripe / desk refunds, negative)
//   status 'paid', positive                      -> money received
//   status 'refunded', positive, not a refund    -> older record: the payment itself marked refunded, i.e. received
//                                                   and returned (counts in both; net 0)
// A refund is reported under the category and method of the payment it returns when that is known.

import { toCents } from './money';

export type MoneyRow = { status?: string | null; amountCents: number; type?: string | null };
export type Money = { receivedCents: number; refundedCents: number };

export function moneyOf(r: MoneyRow): Money {
  const status = String(r.status || '');
  if (status !== 'paid' && status !== 'refunded') return { receivedCents: 0, refundedCents: 0 };
  const amt = r.amountCents;
  if (r.type === 'refund' || amt < 0) return { receivedCents: 0, refundedCents: Math.abs(amt) };
  if (status === 'paid') return { receivedCents: amt, refundedCents: 0 };
  return { receivedCents: amt, refundedCents: amt };
}

export const CATEGORIES = [
  { key: 'services', label: 'Services and deposits' },
  { key: 'tips', label: 'Tips' },
  { key: 'memberships', label: 'Memberships' },
  { key: 'packages', label: 'Packages' },
  { key: 'other', label: 'Other' },
] as const;
export const METHODS = [
  { key: 'online', label: 'Card online (Stripe)' },
  { key: 'card', label: 'Card at the desk' },
  { key: 'cash', label: 'Cash' },
  { key: 'mobilePayment', label: 'Mobile payment' },
  { key: 'bankTransfer', label: 'Bank transfer' },
  { key: 'other', label: 'Other / not recorded' },
] as const;
export type CategoryKey = (typeof CATEGORIES)[number]['key'];
export type MethodKey = (typeof METHODS)[number]['key'];

type Pay = {
  id: any;
  status?: string | null;
  amount: any;
  paymentType?: string | null;
  paymentMethod?: string | null;
  paymentProvider?: string | null;
  paymentDate?: any;
  createdAt?: any;
  appointmentId?: any;
  customerMembershipId?: any;
  packagePurchaseId?: any;
  refundOfPaymentId?: any;
  processingFee?: any;
};

const cents = (v: any) => {
  if (v === null || v === undefined || v === '') return 0;
  try {
    return toCents(String(v));
  } catch {
    return Math.round(Number(v) * 100) || 0;
  }
};
const has = (v: any) => v !== null && v !== undefined && v !== '';

/** The category of a (non-refund) payment from its own fields. */
export function ownCategory(p: Pay): CategoryKey {
  const t = String(p.paymentType || '');
  if (t === 'membership' || has(p.customerMembershipId)) return 'memberships';
  if (t === 'package' || has(p.packagePurchaseId)) return 'packages';
  if (t === 'tip') return 'tips';
  if (t === 'service' || t === 'deposit' || t === 'appointment' || has(p.appointmentId)) return 'services';
  return 'other';
}

export function methodOf(p: Pay): MethodKey {
  const m = String(p.paymentMethod || '');
  if (m === 'card') return 'card'; // includes Stripe card-reader payments at the desk
  if (p.paymentProvider === 'stripe' || m === 'onlineCard') return 'online';
  if (m === 'cash' || m === 'mobilePayment' || m === 'bankTransfer') return m;
  return 'other';
}

/** Category and method of a row; a refund takes them from the payment it returns when that is loaded. */
export function attribute(p: Pay, originals: Map<string, Pay>): { category: CategoryKey; method: MethodKey } {
  const isRefund = p.paymentType === 'refund' || cents(p.amount) < 0;
  const original = isRefund && has(p.refundOfPaymentId) ? originals.get(String(p.refundOfPaymentId)) : undefined;
  if (original) return { category: ownCategory(original), method: methodOf(original) };
  if (isRefund) {
    // No original: use the links the refund row carries (appointment / membership / package), else Other.
    const linked = ownCategory({ ...p, paymentType: null });
    return { category: linked, method: methodOf(p) };
  }
  return { category: ownCategory(p), method: methodOf(p) };
}

// ---------- calendar in the salon's time zone ----------
export function validTimeZone(tz: any): string | null {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return null;
  }
}
export function ymdIn(ms: number, tz: string): string {
  const p: Record<string, string> = {};
  new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(ms))
    .forEach((x) => {
      p[x.type] = x.value;
    });
  return `${p.year}-${p.month}-${p.day}`;
}

/** The instant when the salon clock shows ymd 00:00 (handles daylight saving). */
export function startOfDay(ymd: string, tz: string): Date {
  const [y, m, d] = ymd.split('-').map(Number);
  const want = Date.UTC(y, m - 1, d);
  let guess = want;
  for (let i = 0; i < 4; i += 1) {
    const p: Record<string, string> = {};
    new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(guess))
      .forEach((x) => {
        p[x.type] = x.value;
      });
    const seen = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour) % 24, Number(p.minute));
    if (seen === want) break;
    guess += want - seen;
  }
  return new Date(guess);
}
const YMD = /^\d{4}-\d{2}-\d{2}$/;
export const addDays = (ymd: string, n: number) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};
const monthStart = (ymd: string) => `${ymd.slice(0, 8)}01`;
export const PRESETS = ['thisMonth', 'lastMonth', 'last3', 'thisYear'] as const;

export class RangeError_ extends Error {}

/** Business dates for a preset or a custom range (inclusive), checked: at most 366 days, start on or before end. */
export function resolveRange(input: any, today: string): { start: string; end: string } {
  const preset = input?.preset;
  if (preset === 'thisMonth') return { start: monthStart(today), end: today };
  if (preset === 'lastMonth') {
    const end = addDays(monthStart(today), -1);
    return { start: monthStart(end), end };
  }
  if (preset === 'last3') {
    const [y, m] = today.split('-').map(Number);
    return { start: new Date(Date.UTC(y, m - 3, 1)).toISOString().slice(0, 10), end: today };
  }
  if (preset === 'thisYear') return { start: `${today.slice(0, 4)}-01-01`, end: today };
  const start = String(input?.start || '');
  const end = String(input?.end || '');
  const real = (v: string) => {
    if (!YMD.test(v)) return false;
    const t = Date.parse(`${v}T00:00:00Z`);
    return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
  };
  if (!real(start) || !real(end)) throw new RangeError_('Choose a start date and an end date.');
  if (start > end) throw new RangeError_('The start date must be on or before the end date.');
  if ((Date.parse(end) - Date.parse(start)) / 86400000 > 366) throw new RangeError_('Choose a range of at most one year.');
  return { start, end };
}

type Sum = { receivedCents: number; refundedCents: number; netCents: number; payments: number; refunds: number };
const empty = (): Sum => ({ receivedCents: 0, refundedCents: 0, netCents: 0, payments: 0, refunds: 0 });
const add = (s: Sum, m: Money) => {
  s.receivedCents += m.receivedCents;
  s.refundedCents += m.refundedCents;
  s.netCents += m.receivedCents - m.refundedCents;
  if (m.receivedCents) s.payments += 1;
  if (m.refundedCents) s.refunds += 1;
};

export type Breakdown = {
  totals: Sum & { feesCents: number; feesMissing: number; netAfterFeesCents: number };
  categories: Array<Sum & { key: CategoryKey; label: string; shareOfNet: number | null }>;
  methods: Array<Sum & { key: MethodKey; label: string; shareOfNet: number | null }>;
  periods: Array<{ key: string; netCents: number; byCategory: Record<CategoryKey, number> }>;
  grouping: 'day' | 'month';
};

/**
 * rows: payments whose paymentDate is in the range. originals: payments referenced by refunds (any date).
 * Fees: Stripe processing fees of received Stripe payments in the range; feesMissing counts Stripe payments whose
 * fee is not known yet (the sweep fills it in).
 */
export function breakdown(rows: Pay[], originals: Map<string, Pay>, opts: { from: Date; to: Date; tz: string }): Breakdown {
  const days = (opts.to.getTime() - opts.from.getTime()) / 86400000;
  const grouping: 'day' | 'month' = days <= 62 ? 'day' : 'month';
  const totals = { ...empty(), feesCents: 0, feesMissing: 0, netAfterFeesCents: 0 };
  const cat = new Map<CategoryKey, Sum>(CATEGORIES.map((c) => [c.key, empty()]));
  const met = new Map<MethodKey, Sum>(METHODS.map((m) => [m.key, empty()]));
  const per = new Map<string, { key: string; netCents: number; byCategory: Record<CategoryKey, number> }>();
  for (const p of rows) {
    const m = moneyOf({ status: p.status, amountCents: cents(p.amount), type: p.paymentType });
    if (!m.receivedCents && !m.refundedCents) continue;
    const { category, method } = attribute(p, originals);
    add(totals, m);
    add(cat.get(category)!, m);
    add(met.get(method)!, m);
    if (m.receivedCents && p.paymentProvider === 'stripe') {
      if (has(p.processingFee)) totals.feesCents += cents(p.processingFee);
      else totals.feesMissing += 1;
    } else if (p.paymentType === 'dispute' && has(p.processingFee)) {
      totals.feesCents += cents(p.processingFee); // Stripe's dispute fee
    }
    const when = new Date(p.paymentDate || p.createdAt).getTime();
    const ymd = ymdIn(when, opts.tz);
    const key = grouping === 'day' ? ymd : ymd.slice(0, 7);
    if (!per.has(key)) per.set(key, { key, netCents: 0, byCategory: { services: 0, tips: 0, memberships: 0, packages: 0, other: 0 } });
    const bucket = per.get(key)!;
    bucket.netCents += m.receivedCents - m.refundedCents;
    bucket.byCategory[category] += m.receivedCents - m.refundedCents;
  }
  totals.netAfterFeesCents = totals.netCents - totals.feesCents;
  const share = (n: number) => (totals.netCents > 0 ? Math.round((n / totals.netCents) * 1000) / 10 : null);
  return {
    totals,
    categories: CATEGORIES.map((c) => ({ key: c.key, label: c.label, ...cat.get(c.key)!, shareOfNet: share(cat.get(c.key)!.netCents) })),
    methods: METHODS.map((x) => ({ key: x.key, label: x.label, ...met.get(x.key)!, shareOfNet: share(met.get(x.key)!.netCents) })),
    periods: Array.from(per.values()).sort((a, b) => a.key.localeCompare(b.key)),
    grouping,
  };
}
