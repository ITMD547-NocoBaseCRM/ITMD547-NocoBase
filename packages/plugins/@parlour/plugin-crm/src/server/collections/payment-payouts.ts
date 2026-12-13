import { defineCollection } from '@nocobase/database';

/** Stripe payouts to the bank, with what they contain (summed from paymentPayoutLines) and how much of it matches the CRM. */
export default defineCollection({
  name: 'paymentPayouts',
  title: 'Payment payouts',
  filterTargetKey: 'id',
  fields: [
    { type: 'string', name: 'providerPayoutId', unique: true },
    { type: 'bigInt', name: 'amountCents' },
    { type: 'string', name: 'currency', defaultValue: 'usd' },
    { type: 'string', name: 'status', index: true }, // pending | in_transit | paid | failed | canceled
    { type: 'date', name: 'arrivalDate', index: true },
    { type: 'date', name: 'initiatedAt' },
    { type: 'boolean', name: 'automatic' },
    { type: 'string', name: 'failureMessage' },
    { type: 'boolean', name: 'livemode' },
    // Reconciliation (null until the lines are read; manual payouts are not itemized by Stripe)
    { type: 'boolean', name: 'itemized' },
    { type: 'integer', name: 'lineCount' },
    { type: 'bigInt', name: 'paymentsCents' },
    { type: 'bigInt', name: 'refundsCents' },
    { type: 'bigInt', name: 'disputesCents' },
    { type: 'bigInt', name: 'feesCents' },
    { type: 'bigInt', name: 'otherCents' },
    { type: 'bigInt', name: 'linesNetCents' },
    { type: 'integer', name: 'unmatchedCount' },
    { type: 'date', name: 'reconciledAt' },
  ],
});
