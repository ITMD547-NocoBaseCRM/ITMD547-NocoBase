import { defineCollection } from '@nocobase/database';

/**
 * Refund requests. A refund counts as money only when it succeeds; then a negative 'refunded' row is written to
 * payments (the existing convention used by customers.totalSpent and the statistics) and linked here.
 */
export default defineCollection({
  name: 'paymentRefunds',
  title: 'Payment refunds',
  filterTargetKey: 'id',
  fields: [
    { type: 'bigInt', name: 'paymentId', index: true },
    { type: 'bigInt', name: 'appointmentId' },
    { type: 'bigInt', name: 'customerId' },
    { type: 'bigInt', name: 'amountCents' },
    { type: 'string', name: 'currency', defaultValue: 'usd' },
    { type: 'text', name: 'reason' },
    // pending | succeeded | failed | cancelled
    { type: 'string', name: 'status', defaultValue: 'pending', index: true },
    // stripe | manual (cash and other money returned outside Stripe)
    { type: 'string', name: 'provider' },
    { type: 'string', name: 'providerRefundId', unique: true },
    { type: 'string', name: 'idempotencyKey', unique: true },
    { type: 'bigInt', name: 'requestedByUserId' },
    { type: 'string', name: 'requestedByLabel' },
    { type: 'date', name: 'completedAt' },
    { type: 'string', name: 'failureReason' },
    { type: 'bigInt', name: 'refundPaymentId' },
    // Asked on every refund: does the customer still owe the refunded amount? false = the refund lowers what the
    // appointment costs (goodwill, discount), so it is not shown as outstanding again; true = it is owed again
    // (e.g. a payment refunded by mistake). Refunds recorded before this question existed count as owed.
    { type: 'boolean', name: 'stillOwed', defaultValue: true },
  ],
});
