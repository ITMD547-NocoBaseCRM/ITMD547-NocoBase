import { defineCollection } from '@nocobase/database';

/** Attendance policy (one row; Admin and Manager edit it on the Attendance page). */
export default defineCollection({
  name: 'attendanceSettings',
  title: 'Attendance settings',
  filterTargetKey: 'id',
  fields: [
    { type: 'integer', name: 'lateGraceMinutes', defaultValue: 5 },
    { type: 'integer', name: 'earlyGraceMinutes', defaultValue: 5 },
    { type: 'integer', name: 'missedClockInMinutes', defaultValue: 15 },
    { type: 'integer', name: 'missedClockOutMinutes', defaultValue: 60 },
    // A clock-in this many minutes before a shift starts still belongs to that shift.
    { type: 'integer', name: 'shiftMatchMinutes', defaultValue: 120 },
    // Routine (on-time) clock-in / clock-out notices to Admin and Manager. Exceptions are always sent.
    { type: 'boolean', name: 'notifyRoutine', defaultValue: false },
    { type: 'string', name: 'managementLink' },
    { type: 'string', name: 'employeeLink' },
  ],
});
