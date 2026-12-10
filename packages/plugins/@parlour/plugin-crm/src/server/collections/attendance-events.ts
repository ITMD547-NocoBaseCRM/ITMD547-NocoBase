import { defineCollection } from '@nocobase/database';

/** Append-only attendance audit trail: every clock, break, correction and review, with before/after values. */
export default defineCollection({
  name: 'attendanceEvents',
  title: 'Attendance audit trail',
  filterTargetKey: 'id',
  fields: [
    { type: 'bigInt', name: 'attendanceId', index: true },
    { type: 'bigInt', name: 'staffId', index: true },
    { type: 'bigInt', name: 'requestId' },
    // clock_in | clock_out | break_start | break_end | correction | request_submitted | request_approved |
    // request_rejected | missed_clock_out | missed_clock_in | absent | settings_changed
    { type: 'string', name: 'action', allowNull: false },
    { type: 'bigInt', name: 'actorUserId' },
    { type: 'string', name: 'actorLabel' },
    { type: 'text', name: 'reason' },
    { type: 'json', name: 'before' },
    { type: 'json', name: 'after' },
  ],
});
