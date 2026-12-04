import { defineCollection } from '@nocobase/database';

/**
 * Append-only history of appointment cancellations and reschedules, whoever made them (customer on the booking
 * page, or Admin / Manager / Receptionist in the CRM). The Appointments table itself is unchanged.
 */
export default defineCollection({
  name: 'appointmentChangeEvents',
  title: 'Appointment change history',
  filterTargetKey: 'id',
  fields: [
    { type: 'bigInt', name: 'appointmentId', index: true, allowNull: false },
    // cancelled | rescheduled | reinstated
    { type: 'string', name: 'action', allowNull: false },
    // customer_booking_page | admin | manager | receptionist | staff | system
    { type: 'string', name: 'source', allowNull: false },
    { type: 'bigInt', name: 'actorUserId' },
    { type: 'string', name: 'actorLabel' },
    { type: 'text', name: 'reason' },
    { type: 'string', name: 'previousStatus' },
    { type: 'string', name: 'newStatus' },
    { type: 'date', name: 'previousStartTime' },
    { type: 'date', name: 'previousEndTime' },
    { type: 'date', name: 'newStartTime' },
    { type: 'date', name: 'newEndTime' },
    { type: 'bigInt', name: 'previousStaffId' },
    { type: 'bigInt', name: 'newStaffId' },
    // Set once the notifications for this change were sent (prevents duplicates).
    { type: 'date', name: 'notifiedAt' },
  ],
});
