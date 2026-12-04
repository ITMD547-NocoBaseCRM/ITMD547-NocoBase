import { defineCollection } from '@nocobase/database';

/** Employees' attendance correction requests, reviewed by Admin / Manager. */
export default defineCollection({
  name: 'attendanceCorrectionRequests',
  title: 'Attendance correction requests',
  filterTargetKey: 'id',
  fields: [
    { type: 'bigInt', name: 'staffId', allowNull: false, index: true },
    { type: 'bigInt', name: 'attendanceId', index: true },
    { type: 'bigInt', name: 'breakId' },
    // forgot_clock_in | forgot_clock_out | wrong_clock_in | wrong_clock_out | wrong_break | missing_record
    { type: 'string', name: 'type', allowNull: false },
    { type: 'date', name: 'proposedClockInAt' },
    { type: 'date', name: 'proposedClockOutAt' },
    { type: 'date', name: 'proposedBreakStartAt' },
    { type: 'date', name: 'proposedBreakEndAt' },
    { type: 'text', name: 'reason', allowNull: false },
    { type: 'date', name: 'submittedAt', allowNull: false },
    { type: 'bigInt', name: 'requestedByUserId' },
    // pending | approved | rejected
    { type: 'string', name: 'status', allowNull: false, defaultValue: 'pending', index: true },
    { type: 'bigInt', name: 'reviewedById' },
    { type: 'string', name: 'reviewedByLabel' },
    { type: 'date', name: 'reviewedAt' },
    { type: 'text', name: 'response' },
    { type: 'bigInt', name: 'resultAttendanceId' },
  ],
});
