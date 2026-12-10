import { defineCollection } from '@nocobase/database';

/** Append-only audit of financial actions (who, when, what, before / after). No provider payloads or secrets. */
export default defineCollection({
  name: 'paymentAuditEvents',
  title: 'Payment audit events',
  filterTargetKey: 'id',
  fields: [
    { type: 'string', name: 'action', index: true },
    { type: 'bigInt', name: 'actorUserId' },
    { type: 'string', name: 'actorLabel' },
    { type: 'bigInt', name: 'paymentId' },
    { type: 'bigInt', name: 'appointmentId' },
    { type: 'bigInt', name: 'refundId' },
    { type: 'bigInt', name: 'attemptId' },
    { type: 'json', name: 'details' },
  ],
});
