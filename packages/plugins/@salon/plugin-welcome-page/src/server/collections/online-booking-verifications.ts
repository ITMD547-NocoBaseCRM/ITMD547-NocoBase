import { defineCollection } from '@nocobase/database';

/**
 * Returning-customer verification: a one-time email code, then a short-lived session for prefilling and
 * updating the customer's details. Only hashes are stored (HMAC with APP_KEY).
 */
export default defineCollection({
  name: 'onlineBookingVerifications',
  title: 'Online booking verifications',
  filterTargetKey: 'id',
  fields: [
    { type: 'string', name: 'emailHash', index: true, allowNull: false },
    { type: 'bigInt', name: 'customerId', index: true },
    { type: 'string', name: 'codeHash' },
    { type: 'date', name: 'expiresAt' },
    { type: 'integer', name: 'attempts', defaultValue: 0 },
    { type: 'date', name: 'verifiedAt' },
    { type: 'string', name: 'sessionHash', index: true },
    { type: 'date', name: 'sessionExpiresAt' },
  ],
});
