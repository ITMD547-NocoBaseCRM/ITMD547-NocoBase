import { describe, expect, it } from 'vitest';
import { disputeFeeCents, toDisputeRecord } from '../disputes';

describe('dispute records', () => {
  it('keeps the dispute facts, never card data, and sums the fees Stripe charged', () => {
    const r = toDisputeRecord({
      id: 'dp_1', charge: { id: 'ch_1', payment_method_details: { card: { last4: '4242' } } }, payment_intent: 'pi_1', amount: 5000, currency: 'USD', reason: 'product_not_received',
      status: 'needs_response', created: 1797000000, livemode: true, evidence_details: { due_by: 1797800000, has_evidence: true },
      balance_transactions: [{ amount: -5000, fee: 1500 }, { amount: 5000, fee: -1500 }],
    });
    expect(r).toMatchObject({ providerDisputeId: 'dp_1', providerChargeId: 'ch_1', providerPaymentIntentId: 'pi_1', amountCents: 5000, currency: 'usd', status: 'needs_response', hasEvidence: true, feeCents: 0, livemode: true });
    expect(r.evidenceDueBy?.toISOString()).toBe(new Date(1797800000 * 1000).toISOString());
    expect(JSON.stringify(r)).not.toMatch(/4242/);
    expect(disputeFeeCents({})).toBeNull();
    expect(disputeFeeCents({ balance_transactions: [{ fee: 1500 }] })).toBe(1500);
  });
});
