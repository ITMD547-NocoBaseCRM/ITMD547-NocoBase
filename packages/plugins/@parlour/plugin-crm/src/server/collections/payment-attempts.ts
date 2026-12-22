import { defineCollection } from '@nocobase/database';

/**
 * One Stripe Checkout attempt (a booking payment, or a payment link sent by the front desk). For pay-online
 * bookings the attempt also holds the appointment slot until it is paid or expires (holdsAppointment).
 * Amounts are integer cents computed on the server.
 */
export default defineCollection({
  name: 'paymentAttempts',
  title: 'Payment attempts',
  filterTargetKey: 'id',
  fields: [
    // appointment_full | appointment_deposit | appointment_balance
    { type: 'string', name: 'purpose' },
    // online_booking | payment_link | card_reader
    { type: 'string', name: 'source' },
    // created | open | succeeded | expired | failed | cancelled | exception
    { type: 'string', name: 'status', defaultValue: 'created', index: true },
    { type: 'bigInt', name: 'amountCents' },
    { type: 'string', name: 'currency', defaultValue: 'usd' },
    { type: 'bigInt', name: 'appointmentId', index: true },
    { type: 'bigInt', name: 'customerId' },
    { type: 'bigInt', name: 'onlineBookingId' },
    { type: 'boolean', name: 'holdsAppointment', defaultValue: false },
    { type: 'string', name: 'idempotencyKey', unique: true },
    { type: 'string', name: 'providerCheckoutId', unique: true },
    { type: 'string', name: 'providerPaymentIntentId' },
    { type: 'text', name: 'checkoutUrl' },
    { type: 'date', name: 'expiresAt', index: true },
    { type: 'date', name: 'resolvedAt' },
    { type: 'bigInt', name: 'paymentId' },
    { type: 'bigInt', name: 'createdByUserId' },
    { type: 'string', name: 'exceptionReason' },
    { type: 'string', name: 'lastError' },
    { type: 'integer', name: 'syncFailures', defaultValue: 0 },
    // Membership sign-up links (purpose membership_signup): the plan, and the manual membership being switched.
    { type: 'bigInt', name: 'membershipPlanId' },
    { type: 'bigInt', name: 'convertsMembershipId' },
    // Package payment links (purpose package_purchase).
    { type: 'bigInt', name: 'packagePurchaseId' },
    // Card reader payments (source card_reader): the Stripe Terminal reader the payment was sent to.
    { type: 'string', name: 'providerReaderId' },
    // When the sweep last asked Stripe about this open link (in case its webhook was missed).
    { type: 'date', name: 'checkedAt' },
  ],
});
