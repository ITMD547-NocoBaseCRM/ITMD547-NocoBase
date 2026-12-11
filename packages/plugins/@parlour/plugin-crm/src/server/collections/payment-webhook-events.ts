import { defineCollection } from '@nocobase/database';

/** Verified Stripe events. eventKey = "<test|live>:<event id>" is UNIQUE, so each event is processed once. */
export default defineCollection({
  name: 'paymentWebhookEvents',
  title: 'Payment webhook events',
  filterTargetKey: 'id',
  fields: [
    { type: 'string', name: 'eventKey', unique: true, allowNull: false },
    { type: 'string', name: 'eventType' },
    { type: 'string', name: 'objectId' },
    // received | processed | ignored | failed
    { type: 'string', name: 'status', defaultValue: 'received', index: true },
    { type: 'integer', name: 'attempts', defaultValue: 0 },
    { type: 'date', name: 'receivedAt' },
    { type: 'date', name: 'processedAt' },
    { type: 'string', name: 'lastError' },
  ],
});
