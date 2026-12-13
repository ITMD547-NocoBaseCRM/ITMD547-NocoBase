import { defineCollection } from '@nocobase/database';

/**
 * A package sold to a customer (packages.ts). Credits = sessionsTotal minus the uses that are 'used'. The sale itself
 * is the linked payments row (paymentType package).
 */
export default defineCollection({
  name: 'packagePurchases',
  title: 'Package purchases',
  filterTargetKey: 'id',
  fields: [
    { type: 'bigInt', name: 'customerId', index: true },
    { type: 'bigInt', name: 'packageServiceId' }, // the services row with serviceType 'package'
    { type: 'json', name: 'creditServiceIds' }, // services the credits cover, copied at sale
    { type: 'integer', name: 'sessionsTotal' },
    { type: 'bigInt', name: 'priceCents' },
    // pending (link sent) | active | expired | refunded | cancelled (link not paid)
    { type: 'string', name: 'status', defaultValue: 'pending', index: true },
    { type: 'date', name: 'purchasedAt' },
    { type: 'date', name: 'expiresAt' },
    { type: 'date', name: 'refundedAt' },
    { type: 'bigInt', name: 'paymentId' },
    { type: 'text', name: 'checkoutUrl' },
    { type: 'bigInt', name: 'createdByUserId' },
  ],
});
