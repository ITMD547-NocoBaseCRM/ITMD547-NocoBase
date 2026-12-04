import { defineCollection } from '@nocobase/database';

/**
 * Shift-level exceptions found by the scheduled attendance check: a scheduled shift with no clock-in
 * (missed_clock_in, from start + detection period) and a scheduled shift that ended with no attendance (absent).
 * UNIQUE (shiftId, kind) keeps each flag, and its notification, to one.
 */
export default defineCollection({
  name: 'attendanceShiftFlags',
  title: 'Attendance shift exceptions',
  filterTargetKey: 'id',
  fields: [
    { type: 'string', name: 'flagKey', unique: true, allowNull: false },
    { type: 'bigInt', name: 'shiftId', allowNull: false, index: true },
    { type: 'bigInt', name: 'staffId', allowNull: false, index: true },
    { type: 'dateOnly', name: 'workDate', index: true },
    // missed_clock_in | absent
    { type: 'string', name: 'kind', allowNull: false },
    { type: 'date', name: 'scheduledStartAt' },
    { type: 'date', name: 'scheduledEndAt' },
    { type: 'date', name: 'resolvedAt' },
    { type: 'date', name: 'notifiedAt' },
  ],
});
