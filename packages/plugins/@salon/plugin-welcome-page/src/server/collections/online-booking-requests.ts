import { defineCollection } from '@nocobase/database';

/** Cancel / reschedule requests sent from a booking's management link. The front desk acts on them in the CRM. */
export default defineCollection({
  name: 'onlineBookingRequests',
  title: 'Online booking change requests',
  filterTargetKey: 'id',
  fields: [
    { type: 'bigInt', name: 'bookingId', index: true, allowNull: false },
    { type: 'bigInt', name: 'appointmentId', index: true },
    // cancel | reschedule
    { type: 'string', name: 'kind', allowNull: false },
    { type: 'text', name: 'message' },
    // open | handled
    { type: 'string', name: 'status', defaultValue: 'open' },
    { type: 'date', name: 'handledAt' },
  ],
});
