import { defineCollection } from '@nocobase/database';

/**
 * One row per booking made on the public booking page. The appointment itself lives in `appointments` (with
 * externalSource "online-booking" and externalId = reference); this row holds what the public flow needs:
 * the customer-facing reference, the idempotency key, the hash of the management-link token and delivery state.
 */
export default defineCollection({
  name: 'onlineBookings',
  title: 'Online bookings',
  filterTargetKey: 'id',
  fields: [
    { type: 'string', name: 'reference', unique: true, allowNull: false },
    { type: 'string', name: 'idempotencyKey', unique: true, allowNull: false },
    { type: 'bigInt', name: 'appointmentId', index: true },
    { type: 'bigInt', name: 'customerId', index: true },
    { type: 'bigInt', name: 'staffId', index: true },
    // new | verified | email_match | possible_duplicate
    { type: 'string', name: 'customerMatch' },
    // Details typed by an unverified visitor whose email matched an existing customer: kept for the front desk,
    // never written to the customer record.
    { type: 'json', name: 'submittedDetails' },
    { type: 'string', name: 'manageTokenHash', index: true },
    { type: 'date', name: 'manageTokenExpiresAt' },
    // booked | changeRequested | cancelled | awaiting_payment | payment_expired | payment_failed | payment_exception
    { type: 'string', name: 'status', defaultValue: 'booked' },
    // Pay-online bookings: the management token, encrypted (AES-GCM, APP_KEY), until the confirmation email is sent.
    { type: 'text', name: 'pendingManageToken' },
    { type: 'boolean', name: 'policyAcknowledged', defaultValue: false },
    { type: 'date', name: 'notifiedAt' },
    { type: 'date', name: 'confirmationSentAt' },
    { type: 'text', name: 'confirmationError' },
  ],
});
