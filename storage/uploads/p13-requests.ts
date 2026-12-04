import { defineCollection } from '@nocobase/database';

/**
 * Cancel / reschedule requests from the first version of the management page (customers now cancel and reschedule
 * directly). Kept so existing rows stay readable; nothing writes new rows.
 */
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
