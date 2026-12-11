// Mapping between Stripe objects, internal payment rows and the appointment's overall payment state.
// The payments table keeps its existing convention (used by customers.totalSpent and the statistics):
//   status 'paid'      – money received (amount > 0)
//   status 'refunded'  – money returned (separate row, amount < 0)
//   status 'pending' / 'failed' / 'cancelled' – not money; never counted.
// A refund in progress lives in paymentRefunds until Stripe confirms it; only then is the negative row written.

export const PAYMENT_STATUSES = ['pending', 'processing', 'paid', 'failed', 'cancelled', 'refunded'] as const;
export type PaymentRowStatus = (typeof PAYMENT_STATUSES)[number];

/** Rows that are money (paid or refunded), the only ones that count towards collected totals. */
export function countsAsMoney(row: { status?: string }) {
  return row.status === 'paid' || row.status === 'refunded';
}

export type AppointmentPaymentState = 'not_required' | 'unpaid' | 'pending' | 'partially_paid' | 'paid' | 'partially_refunded' | 'refunded';

export type PaymentSummary = {
  totalCents: number;
  paidCents: number; // successful payments
  refundedCents: number; // successful refunds (positive number)
  netCents: number; // paid − refunded
  waivedCents: number; // refunded amounts the customer no longer owes (refunds with stillOwed = false)
  coveredCents: number; // appointment lines paid with package credits (not money; see packages.ts)
  outstandingCents: number; // max(0, total − waived − net) unless the appointment is cancelled (then 0)
  pendingCents: number; // open checkout attempts
  paymentStatus: AppointmentPaymentState;
};

/**
 * Overall payment state of an appointment.
 * - totalCents: the approved amount payable (sum of the price snapshots), 0 for fully covered appointments.
 * - cancelled appointments owe nothing; a refund after cancellation does not create a new balance.
 * - waivedCents: succeeded refunds staff marked as no longer owed; they lower what is owed instead of reopening it.
 */
export function summarize(input: { totalCents: number; rows: Array<{ status?: string; amountCents: number }>; pendingCents?: number; cancelled?: boolean; waivedCents?: number; coveredCents?: number }): PaymentSummary {
  const paidCents = input.rows.filter((r) => r.status === 'paid').reduce((a, r) => a + Math.max(0, r.amountCents), 0);
  const refundedCents = input.rows.filter((r) => r.status === 'refunded').reduce((a, r) => a + Math.abs(r.amountCents), 0);
  const netCents = paidCents - refundedCents;
  const totalCents = Math.max(0, input.totalCents);
  const coveredCents = Math.min(totalCents, Math.max(0, input.coveredCents || 0));
  const waivedCents = Math.min(totalCents - coveredCents, Math.max(0, input.waivedCents || 0));
  const dueCents = totalCents - coveredCents - waivedCents;
  const outstandingCents = input.cancelled ? 0 : Math.max(0, dueCents - netCents);
  const pendingCents = Math.max(0, input.pendingCents || 0);
  let paymentStatus: AppointmentPaymentState;
  if (refundedCents > 0 && netCents <= 0 && paidCents > 0) paymentStatus = 'refunded';
  else if (refundedCents > 0) paymentStatus = 'partially_refunded';
  else if (dueCents === 0) paymentStatus = totalCents > 0 || paidCents > 0 ? 'paid' : 'not_required'; // e.g. fully covered by package credits
  else if (netCents >= dueCents) paymentStatus = 'paid';
  else if (netCents > 0) paymentStatus = 'partially_paid';
  else if (pendingCents > 0) paymentStatus = 'pending';
  else paymentStatus = 'unpaid';
  return { totalCents, paidCents, refundedCents, netCents, waivedCents, coveredCents, outstandingCents, pendingCents, paymentStatus };
}

/** Stripe Checkout Session → our attempt status. Only `paid` (or `no_payment_required`) means money arrived. */
export function checkoutOutcome(session: { status?: string | null; payment_status?: string | null }): 'paid' | 'open' | 'expired' | 'unpaid_complete' {
  if (session.payment_status === 'paid') return 'paid';
  if (session.status === 'expired') return 'expired';
  if (session.status === 'complete') return 'unpaid_complete'; // async methods: wait for async_payment_succeeded
  return 'open';
}

/** Stripe Refund.status → refund row status. */
export function refundOutcome(status: string | null | undefined): 'pending' | 'succeeded' | 'failed' | 'cancelled' {
  if (status === 'succeeded') return 'succeeded';
  if (status === 'failed') return 'failed';
  if (status === 'canceled') return 'cancelled';
  return 'pending'; // pending, requires_action
}

/** Attempt states only move forward: a late 'expired' or 'failed' never overwrites 'succeeded'. */
const RANK: Record<string, number> = { created: 0, open: 1, processing: 2, failed: 3, expired: 3, cancelled: 3, succeeded: 4, exception: 4 };
export function canMoveAttempt(from: string, to: string) {
  return (RANK[to] ?? -1) > (RANK[from] ?? -1);
}
