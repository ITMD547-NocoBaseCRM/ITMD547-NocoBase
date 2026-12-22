import { defineCollection } from '@nocobase/database';

/** One Stripe balance transaction inside a payout, matched to the CRM payment, refund or dispute when found. */
export default defineCollection({
  name: 'paymentPayoutLines',
  title: 'Payment payout lines',
  filterTargetKey: 'id',
  fields: [
    { type: 'bigInt', name: 'payoutId', index: true },
    { type: 'string', name: 'balanceTransactionId', unique: true },
    { type: 'string', name: 'type' },
    // payment | refund | dispute | fee | other
    { type: 'string', name: 'kind' },
    { type: 'bigInt', name: 'amountCents' },
    { type: 'bigInt', name: 'feeCents' },
    { type: 'bigInt', name: 'netCents' },
    { type: 'string', name: 'sourceId' },
    { type: 'string', name: 'chargeId' },
    { type: 'string', name: 'description' },
    { type: 'date', name: 'occurredAt' },
    { type: 'bigInt', name: 'paymentId', index: true },
    { type: 'bigInt', name: 'disputeId' },
  ],
});
