import { describe, expect, it } from 'vitest';
import { lineKind, summarize } from '../payouts';

describe('payout lines', () => {
  it('classifies Stripe balance transactions', () => {
    expect(lineKind({ type: 'charge', reportingCategory: 'charge', sourceId: 'ch_1' })).toBe('payment');
    expect(lineKind({ type: 'payment', reportingCategory: 'charge', sourceId: 'py_1' })).toBe('payment');
    expect(lineKind({ type: 'refund', reportingCategory: 'refund', sourceId: 're_1' })).toBe('refund');
    expect(lineKind({ type: 'adjustment', reportingCategory: 'dispute', sourceId: 'du_1' })).toBe('dispute');
    expect(lineKind({ type: 'adjustment', reportingCategory: 'dispute_reversal', sourceId: 'du_1' })).toBe('dispute');
    expect(lineKind({ type: 'stripe_fee', reportingCategory: 'fee', sourceId: null })).toBe('fee');
    expect(lineKind({ type: 'payout', reportingCategory: 'payout', sourceId: 'po_1' })).toBe('payout');
    expect(lineKind({ type: 'adjustment', reportingCategory: 'other_adjustment', sourceId: 'x' })).toBe('other');
  });

  it('sums a payout and counts unmatched payments, refunds and disputes (not fees)', () => {
    const s = summarize([
      { kind: 'payment', amountCents: 10000, feeCents: 320, netCents: 9680, paymentId: 1 },
      { kind: 'payment', amountCents: 2000, feeCents: 88, netCents: 1912 },
      { kind: 'refund', amountCents: -500, feeCents: 0, netCents: -500, paymentId: 2 },
      { kind: 'dispute', amountCents: -1100, feeCents: 1500, netCents: -2600 },
      { kind: 'fee', amountCents: -200, feeCents: 0, netCents: -200 },
      { kind: 'payout', amountCents: -8292, feeCents: 0, netCents: -8292 },
    ]);
    expect(s).toEqual({ paymentsCents: 12000, refundsCents: -500, disputesCents: -1100, feesCents: 320 + 88 + 1500 + 200, otherCents: 0, linesNetCents: 8292, unmatchedCount: 2, lineCount: 5 });
  });
});
