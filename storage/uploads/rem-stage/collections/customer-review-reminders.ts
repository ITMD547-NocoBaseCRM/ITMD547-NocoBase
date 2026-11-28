import { defineCollection } from '@nocobase/database';
import { INVITATIONS, REMINDERS } from '../../constants';

/**
 * Review reminder log and outbox: one row per invitation and reminder number (1 = first, 2 = final).
 *
 * - Rows are created when the initial invitation email was successfully sent (never before), with the scheduled
 *   time; the unique (invitationId, reminderNumber) index makes scheduling idempotent and caps reminders at two.
 * - A send claims the row with a compare-and-set on (status, attempts) and a 5-minute lock, so two scheduler runs
 *   (a workflow retry, two app instances) can never send the same reminder twice at the same time.
 * - `tokenHash`: the review link in a reminder email carries a NEW token for the same invitation (the original
 *   token is never stored, so it cannot be re-sent). Only its HMAC is stored here, like invitations.tokenHash.
 *   The original link keeps working; using either one consumes the invitation. `tokenRetiredAt` is set when
 *   staff resend the invitation (all earlier links stop working, as before).
 *
 * Status: scheduled -> sending -> sent | failed (retried automatically up to maxAttempts, then manually);
 * cancelled (a stop condition: review submitted, link used/revoked/expired, opt-out, appointment no longer
 * completed); superseded (the first reminder was due together with the final one, only the final was sent).
 */
export default defineCollection({
  name: REMINDERS,
  title: 'Customer review reminders',
  filterTargetKey: 'id',
  autoGenId: false,
  timestamps: true,
  fields: [
    { type: 'snowflakeId', name: 'id', primaryKey: true, allowNull: false },
    { type: 'bigInt', name: 'invitationId', allowNull: false, index: true },
    { type: 'bigInt', name: 'appointmentId', allowNull: false, index: true },
    { type: 'bigInt', name: 'customerId', allowNull: false },
    { type: 'bigInt', name: 'staffId', allowNull: false },
    { type: 'integer', name: 'reminderNumber', allowNull: false },
    { type: 'datetimeTz', name: 'scheduledAt', allowNull: false },
    { type: 'string', name: 'status', allowNull: false, defaultValue: 'scheduled' },
    // schedule | manual | retry (how the last attempt started)
    { type: 'string', name: 'trigger' },
    { type: 'integer', name: 'attempts', allowNull: false, defaultValue: 0 },
    { type: 'datetimeTz', name: 'lastAttemptAt' },
    { type: 'datetimeTz', name: 'lockedUntil' },
    { type: 'datetimeTz', name: 'sentAt' },
    { type: 'string', name: 'stopReason' },
    { type: 'text', name: 'lastError' },
    { type: 'string', name: 'messageId' },
    { type: 'string', name: 'tokenHash', unique: true, hidden: true },
    { type: 'datetimeTz', name: 'tokenRetiredAt' },
    // In-app notification sent to Admins/Managers for this reminder (once; see notifiedAt).
    { type: 'datetimeTz', name: 'notifiedAt' },
    { type: 'string', name: 'notificationKey' },
    { type: 'json', name: 'notificationIds' },
    { type: 'bigInt', name: 'createdById' },
    { type: 'belongsTo', name: 'createdBy', target: 'users', foreignKey: 'createdById', constraints: false },
    { type: 'belongsTo', name: 'invitation', target: INVITATIONS, foreignKey: 'invitationId', constraints: false },
  ],
  indexes: [
    { unique: true, fields: ['invitationId', 'reminderNumber'], name: 'customer_review_reminders_invitation_number' },
    { fields: ['status', 'scheduledAt'], name: 'customer_review_reminders_due' },
  ],
});
