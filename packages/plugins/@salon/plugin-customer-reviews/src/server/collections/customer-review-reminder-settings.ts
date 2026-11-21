import { defineCollection } from '@nocobase/database';
import { REMINDER_SETTINGS } from '../../constants';

/**
 * Review reminder settings (one row, id 1). Changed only through customerReviewAdmin:updateReminderSettings,
 * which Admins (and root) may call. Values are clamped on read and write (core/reminders.ts normalizeSettings).
 */
export default defineCollection({
  name: REMINDER_SETTINGS,
  title: 'Customer review reminder settings',
  filterTargetKey: 'id',
  autoGenId: false,
  timestamps: true,
  fields: [
    { type: 'bigInt', name: 'id', primaryKey: true, allowNull: false },
    { type: 'boolean', name: 'enabled', allowNull: false, defaultValue: true },
    { type: 'integer', name: 'firstReminderHours', allowNull: false, defaultValue: 48 },
    { type: 'integer', name: 'finalReminderHours', allowNull: false, defaultValue: 120 },
    { type: 'integer', name: 'maxAttempts', allowNull: false, defaultValue: 3 },
    { type: 'integer', name: 'retryDelayMinutes', allowNull: false, defaultValue: 30 },
    { type: 'boolean', name: 'notifyManagers', allowNull: false, defaultValue: true },
    { type: 'boolean', name: 'receptionistCanRetry', allowNull: false, defaultValue: false },
    { type: 'bigInt', name: 'updatedById' },
  ],
});
