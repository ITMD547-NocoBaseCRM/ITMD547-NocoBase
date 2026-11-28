import { defineCollection } from '@nocobase/database';

/**
 * Actual working time (one row per clock-in/clock-out session). Planned time stays in `employeeShifts`, which
 * attendance never changes. Written only by the attendance service (`attendance` resource); the collection API
 * is read-only for Admin/Manager and closed to everyone else.
 *
 * staffId / shiftId are scalar keys (the staff and shift collections are configured in the database and load
 * after plugin collections, as in the availability plugin). Shift times are copied at clock-in (snapshot), so
 * later shift edits never rewrite history.
 */
export default defineCollection({
  name: 'employeeAttendance',
  title: 'Employee attendance',
  filterTargetKey: 'id',
  fields: [
    { type: 'bigInt', name: 'staffId', allowNull: false, index: true },
    { type: 'bigInt', name: 'shiftId', index: true },
    { type: 'dateOnly', name: 'workDate', allowNull: false, index: true },
    { type: 'date', name: 'clockInAt', allowNull: false },
    { type: 'date', name: 'clockOutAt' },
    { type: 'date', name: 'scheduledStartAt' },
    { type: 'date', name: 'scheduledEndAt' },
    { type: 'integer', name: 'grossMinutes' },
    { type: 'integer', name: 'breakMinutes', defaultValue: 0 },
    { type: 'integer', name: 'workedMinutes' },
    { type: 'integer', name: 'lateMinutes', defaultValue: 0 },
    { type: 'integer', name: 'earlyArrivalMinutes', defaultValue: 0 },
    { type: 'integer', name: 'earlyDepartureMinutes', defaultValue: 0 },
    { type: 'integer', name: 'extraMinutes', defaultValue: 0 },
    // clocked_in | on_break | clocked_out | incomplete (still open, clock-out missed)
    { type: 'string', name: 'status', allowNull: false, defaultValue: 'clocked_in', index: true },
    // Independent indicators (an employee can be clocked in and late at the same time).
    { type: 'boolean', name: 'isLate', defaultValue: false },
    { type: 'boolean', name: 'isEarlyDeparture', defaultValue: false },
    { type: 'boolean', name: 'hasExtraTime', defaultValue: false },
    { type: 'boolean', name: 'isUnscheduled', defaultValue: false },
    { type: 'boolean', name: 'missedClockOut', defaultValue: false },
    // Set while the session is open (= staffId); NULL once closed. UNIQUE: one open session per employee,
    // enforced by the database even under concurrent requests.
    { type: 'string', name: 'openKey', unique: true },
    // self | correction | manager
    { type: 'string', name: 'source', defaultValue: 'self' },
    // How the action was verified (today: the authenticated CRM session). Future: QR, kiosk, network, GPS.
    { type: 'json', name: 'verification' },
    { type: 'date', name: 'originalClockInAt' },
    { type: 'date', name: 'originalClockOutAt' },
    { type: 'boolean', name: 'corrected', defaultValue: false },
    { type: 'text', name: 'notes' },
    { type: 'date', name: 'lateNotifiedAt' },
    { type: 'date', name: 'unscheduledNotifiedAt' },
    { type: 'date', name: 'missedClockOutNotifiedAt' },
    { type: 'date', name: 'earlyDepartureNotifiedAt' },
  ],
});
