import { defineCollection } from '@nocobase/database';

/**
 * Card disputes (chargebacks) reported by Stripe. One row per Stripe dispute, updated as it changes. The money only
 * moves in `payments` when a dispute is lost: then one negative row (paymentType dispute) is written and linked here.
 */
export default defineCollection({
  name: 'paymentDisputes',
  title: 'Payment disputes',
  filterTargetKey: 'id',
  fields: [
    { type: 'string', name: 'providerDisputeId', unique: true },
    { type: 'string', name: 'providerChargeId', index: true },
    { type: 'string', name: 'providerPaymentIntentId' },
    { type: 'bigInt', name: 'paymentId', index: true },
    { type: 'bigInt', name: 'appointmentId' },
    { type: 'bigInt', name: 'customerId' },
    { type: 'bigInt', name: 'amountCents' },
    { type: 'string', name: 'currency', defaultValue: 'usd' },
    { type: 'string', name: 'reason' },
    // Stripe status: warning_needs_response | warning_under_review | warning_closed | needs_response | under_review | won | lost | prevented
    { type: 'string', name: 'status', index: true },
    { type: 'date', name: 'evidenceDueBy' },
    { type: 'boolean', name: 'hasEvidence' },
    // Stripe's dispute fees (sum of the dispute's balance transaction fees), when known
    { type: 'bigInt', name: 'feeCents' },
    { type: 'boolean', name: 'livemode' },
    { type: 'date', name: 'openedAt' },
    { type: 'date', name: 'closedAt' },
    // The negative payments row written when the dispute was lost
    { type: 'bigInt', name: 'disputePaymentId' },
  ],
});
