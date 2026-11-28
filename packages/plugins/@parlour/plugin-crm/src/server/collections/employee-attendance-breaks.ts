import { defineCollection } from '@nocobase/database';

/** Breaks within an attendance session. `openKey` (= attendanceId while open) is UNIQUE: one active break per session. */
export default defineCollection({
  name: 'employeeAttendanceBreaks',
  title: 'Employee attendance breaks',
  filterTargetKey: 'id',
  fields: [
    { type: 'bigInt', name: 'attendanceId', allowNull: false, index: true },
    { type: 'bigInt', name: 'staffId', allowNull: false, index: true },
    { type: 'date', name: 'startedAt', allowNull: false },
    { type: 'date', name: 'endedAt' },
    { type: 'integer', name: 'durationMinutes' },
    // No approved paid/unpaid policy: every break is a plain "break" (no payable-time split).
    { type: 'string', name: 'breakType', defaultValue: 'break' },
    { type: 'string', name: 'openKey', unique: true },
    { type: 'date', name: 'originalStartedAt' },
    { type: 'date', name: 'originalEndedAt' },
  ],
});
