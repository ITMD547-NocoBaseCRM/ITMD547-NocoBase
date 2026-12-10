import { describe, expect, it } from 'vitest';
import { canMoveAttempt, checkoutOutcome, refundOutcome, summarize } from '../status';

describe('appointment payment summary', () => {
  it('handles deposit then balance (spec example)', () => {
    const dep = summarize({ totalCents: 12000, rows: [{ status: 'paid', amountCents: 3000 }] });
    expect(dep).toMatchObject({ netCents: 3000, outstandingCents: 9000, paymentStatus: 'partially_paid' });
    const full = summarize({ totalCents: 12000, rows: [{ status: 'paid', amountCents: 3000 }, { status: 'paid', amountCents: 9000 }] });
    expect(full).toMatchObject({ outstandingCents: 0, paymentStatus: 'paid' });
  });
  it('ignores pending, failed and cancelled rows', () => {
    const s = summarize({ totalCents: 5000, rows: [{ status: 'failed', amountCents: 5000 }, { status: 'pending', amountCents: 5000 }], pendingCents: 5000 });
    expect(s).toMatchObject({ paidCents: 0, outstandingCents: 5000, paymentStatus: 'pending' });
  });
  it('tracks refunds without creating a new balance for cancelled appointments', () => {
    const rows = [{ status: 'paid', amountCents: 5000 }, { status: 'refunded', amountCents: -2000 }];
    expect(summarize({ totalCents: 5000, rows })).toMatchObject({ netCents: 3000, outstandingCents: 2000, paymentStatus: 'partially_refunded' });
    expect(summarize({ totalCents: 5000, rows, cancelled: true }).outstandingCents).toBe(0);
    expect(summarize({ totalCents: 5000, rows: [rows[0], { status: 'refunded', amountCents: -5000 }], cancelled: true }).paymentStatus).toBe('refunded');
  });
  it('marks zero-total appointments as not requiring payment', () => {
    expect(summarize({ totalCents: 0, rows: [] }).paymentStatus).toBe('not_required');
  });
});

describe('Stripe status mapping', () => {
  it('counts only paid checkout sessions as money', () => {
    expect(checkoutOutcome({ status: 'complete', payment_status: 'paid' })).toBe('paid');
    expect(checkoutOutcome({ status: 'complete', payment_status: 'unpaid' })).toBe('unpaid_complete');
    expect(checkoutOutcome({ status: 'expired', payment_status: 'unpaid' })).toBe('expired');
    expect(checkoutOutcome({ status: 'open', payment_status: 'unpaid' })).toBe('open');
  });
  it('maps refunds', () => {
    expect(refundOutcome('succeeded')).toBe('succeeded');
    expect(refundOutcome('requires_action')).toBe('pending');
    expect(refundOutcome('canceled')).toBe('cancelled');
  });
  it('never moves an attempt backwards (out-of-order events)', () => {
    expect(canMoveAttempt('open', 'succeeded')).toBe(true);
    expect(canMoveAttempt('succeeded', 'expired')).toBe(false);
    expect(canMoveAttempt('succeeded', 'failed')).toBe(false);
    expect(canMoveAttempt('expired', 'succeeded')).toBe(true); // late payment after expiry is still recorded
  });
  it('a refund the customer no longer owes lowers the amount due; an owed one reopens the balance', () => {
    const rows = [{ status: 'paid', amountCents: 12000 }, { status: 'refunded', amountCents: -2000 }];
    expect(summarize({ totalCents: 12000, rows })).toMatchObject({ outstandingCents: 2000, waivedCents: 0, paymentStatus: 'partially_refunded' });
    expect(summarize({ totalCents: 12000, rows, waivedCents: 2000 })).toMatchObject({ outstandingCents: 0, waivedCents: 2000, paymentStatus: 'partially_refunded' });
    expect(summarize({ totalCents: 12000, rows, waivedCents: 50000 }).waivedCents).toBe(12000);
    expect(summarize({ totalCents: 12000, rows, waivedCents: 2000, cancelled: true }).outstandingCents).toBe(0);
  });
});
