import { Op } from '@nocobase/database';
import PluginNotificationManagerServer from '@nocobase/plugin-notification-manager';
import type { Application } from '@nocobase/server';
import {
  AttendanceSettings, MINUTE, addDays, arrival, atBusinessTime, attendanceStats, departure, extraMinutes, localDate,
  periodDates, pickShift, readSettings, sessionMetrics, toCsv, toMinutes,
} from './core';
import { OnsiteVerification } from './onsite';
import { AttendanceAction, AttendanceError, AttendanceVerifier } from './verification';

/**
 * Centralised attendance service. Every attendance change goes through here (the `attendance` resource); the
 * attendance tables are read-only through the collection API, so the rules below can't be bypassed.
 *
 * - Identity: the employee is always the one linked to the signed-in user (`staff.userId`), never an id from the
 *   browser. Timestamps are always the server's clock.
 * - Concurrency: each action runs in a transaction that locks the employee's staff row (the same lock the
 *   scheduling code uses); UNIQUE open keys back this up at the database level (one open session per employee,
 *   one open break per session).
 * - Idempotency: repeating clock-in / clock-out / break actions returns the current state instead of failing
 *   (`already: true`).
 * - Shifts are never changed: they are planned time; attendance is actual time, with a copy of the shift's times.
 */

const OPEN_STATUSES = ['clocked_in', 'on_break', 'incomplete'];
const MANAGER_ROLES = ['root', 'admin', 'manager'];
export const CORRECTION_TYPES = ['forgot_clock_in', 'forgot_clock_out', 'wrong_clock_in', 'wrong_clock_out', 'wrong_break', 'missing_record'];
const LABELS: Record<string, string> = {
  forgot_clock_in: 'Forgot to clock in', forgot_clock_out: 'Forgot to clock out', wrong_clock_in: 'Incorrect clock-in time',
  wrong_clock_out: 'Incorrect clock-out time', wrong_break: 'Incorrect break record', missing_record: 'Missing attendance record',
};

const plain = (row: any) => (row?.get ? row.get({ plain: true }) : row);
const iso = (v: any) => (v ? new Date(v).toISOString() : null);
const name = (s: any) => [s?.firstName, s?.lastName].filter(Boolean).join(' ').trim() || 'Employee';

type Identity = { user: { id: any; label: string }; roles: string[]; staff: any; evidence: Record<string, unknown> };

export class AttendanceService {
  readonly verifier = new AttendanceVerifier();
  readonly onsite: OnsiteVerification;

  constructor(private readonly app: Application) {
    this.onsite = new OnsiteVerification(app, () => this);
    // On-site verification (kiosk QR code and/or studio network) for clock and break actions, per the settings.
    this.verifier.registerCheck('onsite', this.onsite.check);
  }

  private get db(): any {
    return this.app.db;
  }

  private repo(n: string) {
    return this.db.getRepository(n);
  }

  private model(n: string) {
    return this.db.getModel(n);
  }

  // ------------------------------------------------------------------ configuration

  async settingsRow() {
    return plain(await this.repo('attendanceSettings').findOne({ sort: ['id'] })) || {};
  }

  async settings(): Promise<AttendanceSettings & { managementLink: string; employeeLink: string }> {
    const row = await this.settingsRow();
    return {
      ...readSettings(row),
      managementLink: row.managementLink || (await this.pageLink('Attendance')),
      employeeLink: row.employeeLink || (await this.pageLink('My Attendance')),
    };
  }

  /** Link to a CRM menu page by title (for notifications), e.g. the Attendance page. */
  private async pageLink(title: string) {
    const route = plain(await this.repo('desktopRoutes').findOne({ filter: { title, type: 'flowPage' }, fields: ['schemaUid'] }));
    return route?.schemaUid ? `/admin/${route.schemaUid}` : '/admin';
  }

  /** Attendance is tracked from when it was set up (the settings row); earlier shifts are never counted as missed. */
  async trackingSince() {
    const row = await this.settingsRow();
    return row.createdAt ? new Date(row.createdAt).getTime() : Date.now();
  }

  async businessHours() {
    const row = plain(await this.repo('systemSettings').findOne({}));
    const h = row?.options?.bwBusinessHours || {};
    return { timeZone: h.timeZone || 'America/Chicago', open: h.open || '07:00', close: h.close || '19:00' };
  }

  // ------------------------------------------------------------------ identity and verification

  rolesOf(ctx: any): string[] {
    return ctx.state?.currentRoles?.length ? ctx.state.currentRoles : [ctx.state?.currentRole].filter(Boolean);
  }

  isManager(ctx: any) {
    return this.rolesOf(ctx).some((r) => MANAGER_ROLES.includes(r));
  }

  assertManager(ctx: any) {
    if (!this.isManager(ctx)) throw new AttendanceError('forbidden', 'Only Admin and Manager can do this.', 403);
  }

  private async identity(ctx: any, action: AttendanceAction): Promise<Identity> {
    const u = ctx.state?.currentUser;
    const user = u ? { id: u.id, label: u.nickname || u.username || u.email || `User ${u.id}` } : null;
    const staff = user ? plain(await this.repo('staff').findOne({ filter: { userId: user.id }, fields: ['id', 'firstName', 'lastName', 'active', 'userId'] })) : null;
    const roles = this.rolesOf(ctx);
    const body = { ...(ctx.action?.params || {}), ...(ctx.action?.params?.values || {}) };
    const evidence = await this.verifier.verify({ action, user, roles, staff, request: { ip: this.onsite.clientIp(ctx) || undefined, headers: ctx.request?.headers, body } });
    return { user: user as any, roles, staff, evidence };
  }

  private async lockStaff(staffId: any, transaction: any) {
    await this.model('staff').findAll({ where: { id: staffId }, attributes: ['id'], transaction, lock: transaction.LOCK?.UPDATE || 'UPDATE' });
  }

  private async event(values: any, transaction?: any) {
    await this.repo('attendanceEvents').create({ values, transaction });
  }

  // ------------------------------------------------------------------ state

  private async openSession(staffId: any, transaction?: any) {
    return this.model('employeeAttendance').findOne({ where: { staffId, status: OPEN_STATUSES }, order: [['clockInAt', 'DESC']], transaction });
  }

  private async breaksOf(attendanceIds: any[], transaction?: any) {
    if (!attendanceIds.length) return [];
    return (await this.model('employeeAttendanceBreaks').findAll({ where: { attendanceId: attendanceIds }, order: [['startedAt', 'ASC']], transaction })).map(plain);
  }

  /** Session for display: live metrics for open sessions (measured to the server's now). */
  private present(a: any, breaks: any[], now = Date.now()) {
    const own = breaks.filter((b) => String(b.attendanceId) === String(a.id));
    const open = OPEN_STATUSES.includes(a.status);
    const m = sessionMetrics({ clockInAt: a.clockInAt, clockOutAt: open ? null : a.clockOutAt, breaks: own, now });
    return {
      id: String(a.id), workDate: a.workDate, status: a.status, clockInAt: iso(a.clockInAt), clockOutAt: iso(a.clockOutAt),
      scheduledStartAt: iso(a.scheduledStartAt), scheduledEndAt: iso(a.scheduledEndAt), shiftId: a.shiftId ? String(a.shiftId) : null,
      grossMinutes: open ? toMinutes(m.grossMs) : a.grossMinutes, breakMinutes: open ? toMinutes(m.breakMs) : a.breakMinutes,
      workedMinutes: open ? toMinutes(m.workedMs) : a.workedMinutes, lateMinutes: a.lateMinutes || 0, earlyArrivalMinutes: a.earlyArrivalMinutes || 0,
      earlyDepartureMinutes: a.earlyDepartureMinutes || 0, extraMinutes: a.extraMinutes || 0,
      indicators: { late: !!a.isLate, earlyDeparture: !!a.isEarlyDeparture, extraTime: !!a.hasExtraTime, unscheduled: !!a.isUnscheduled, missedClockOut: !!a.missedClockOut, corrected: !!a.corrected },
      breaks: own.map((b) => ({ id: String(b.id), startedAt: iso(b.startedAt), endedAt: iso(b.endedAt), durationMinutes: b.endedAt ? b.durationMinutes : toMinutes(now - new Date(b.startedAt).getTime()) })),
    };
  }

  async stateFor(staff: any) {
    const now = Date.now();
    const { timeZone } = await this.businessHours();
    const today = localDate(now, timeZone);
    const dayStart = atBusinessTime(today, '00:00', timeZone);
    const dayEnd = atBusinessTime(addDays(today, 1), '00:00', timeZone);
    const open = plain(await this.openSession(staff.id));
    const sessions = (await this.model('employeeAttendance').findAll({ where: { staffId: staff.id, workDate: today }, order: [['clockInAt', 'ASC']] })).map(plain);
    if (open && !sessions.some((s: any) => String(s.id) === String(open.id))) sessions.unshift(open);
    const breaks = await this.breaksOf(sessions.map((s: any) => s.id));
    const shifts = (await this.repo('employeeShifts').find({
      filter: { staffId: staff.id, startTime: { $lt: dayEnd }, endTime: { $gt: dayStart }, status: { $ne: 'cancelled' } },
      fields: ['id', 'startTime', 'endTime', 'status', 'shiftType'], sort: ['startTime'],
    })).map(plain);
    const presented = sessions.map((s: any) => this.present(s, breaks, now));
    const current = open ? presented.find((s: any) => s.id === String(open.id)) : null;
    return {
      serverNow: new Date(now).toISOString(), timeZone, today,
      employee: { name: name(staff) },
      status: open ? open.status : 'clocked_out',
      current,
      activeBreak: current ? current.breaks.find((b: any) => !b.endedAt) || null : null,
      sessions: presented,
      shifts: shifts.map((s: any) => ({ id: String(s.id), startTime: iso(s.startTime), endTime: iso(s.endTime), status: s.status, shiftType: s.shiftType })),
      totals: {
        workedMinutes: presented.reduce((a: number, s: any) => a + (s.workedMinutes || 0), 0),
        breakMinutes: presented.reduce((a: number, s: any) => a + (s.breakMinutes || 0), 0),
      },
    };
  }

  async me(ctx: any) {
    const id = await this.identity(ctx, 'view');
    return { ...(await this.stateFor(id.staff)), canManage: this.isManager(ctx), verification: await this.onsite.requirements() };
  }

  // ------------------------------------------------------------------ clock in / out

  async clockIn(ctx: any) {
    const id = await this.identity(ctx, 'clock_in');
    const staffId = id.staff.id;
    const settings = await this.settings();
    const { timeZone } = await this.businessHours();
    const transaction = await this.db.sequelize.transaction();
    let created: any = null;
    let shift: any = null;
    try {
      await this.lockStaff(staffId, transaction);
      if (await this.openSession(staffId, transaction)) {
        await transaction.commit();
        return { ...(await this.stateFor(id.staff)), already: true };
      }
      const now = new Date();
      const shifts = (await this.model('employeeShifts').findAll({ where: { staffId }, transaction })).map(plain)
        .filter((s: any) => new Date(s.endTime).getTime() > now.getTime() && new Date(s.startTime).getTime() - settings.shiftMatchMinutes * MINUTE <= now.getTime());
      shift = pickShift(shifts, now.getTime(), settings.shiftMatchMinutes);
      const earlier = shift ? (await this.model('employeeAttendance').findAll({ where: { shiftId: shift.id }, transaction })).map(plain) : [];
      // Late / early arrival only for the first session of a shift.
      const arr = shift && !earlier.length ? arrival(now, shift.startTime, settings.lateGraceMinutes) : { isLate: false, lateMinutes: 0, earlyArrivalMinutes: 0 };
      created = await this.repo('employeeAttendance').create({
        values: {
          staffId, shiftId: shift ? shift.id : null, workDate: localDate(now, timeZone), clockInAt: now,
          scheduledStartAt: shift ? shift.startTime : null, scheduledEndAt: shift ? shift.endTime : null,
          status: 'clocked_in', openKey: String(staffId), isUnscheduled: !shift, ...arr, breakMinutes: 0,
          source: 'self', verification: id.evidence,
        },
        transaction,
      });
      // Back for the same shift: an earlier session of it was not an early departure after all.
      if (earlier.length) await this.model('employeeAttendance').update({ isEarlyDeparture: false, earlyDepartureMinutes: 0 }, { where: { shiftId: shift.id }, transaction });
      await this.onsite.record(id.evidence, staffId, 'clock_in', created.get('id'), transaction, id.user);
      await this.event({ attendanceId: created.get('id'), staffId, action: 'clock_in', actorUserId: id.user.id, actorLabel: id.user.label, after: { clockInAt: now, shiftId: shift?.id ?? null, ...arr } }, transaction);
      await transaction.commit();
    } catch (error: any) {
      await transaction.rollback();
      if (error?.name === 'SequelizeUniqueConstraintError') return { ...(await this.stateFor(id.staff)), already: true };
      throw error;
    }
    if (shift) await this.model('attendanceShiftFlags').update({ resolvedAt: new Date() }, { where: { shiftId: shift.id, kind: 'missed_clock_in', resolvedAt: null } });
    this.afterClockIn(String(created.get('id'))).catch((e) => this.app.logger.warn('attendance: clock-in notices failed', { error: e?.message }));
    return await this.stateFor(id.staff);
  }

  /** Appointments the employee still has today after now (no prices). Used to warn before clocking out. */
  async upcomingAppointments(staffId: any, until?: Date) {
    const { timeZone } = await this.businessHours();
    const now = new Date();
    const end = until || atBusinessTime(addDays(localDate(now, timeZone), 1), '00:00', timeZone);
    const rows = (await this.repo('appointments').find({
      filter: { staffId, startTime: { $gte: now, $lt: end }, status: { $in: ['scheduled', 'confirmed'] } },
      fields: ['id', 'startTime', 'endTime', 'customerId'], appends: ['customer', 'appointmentServices.service'], sort: ['startTime'], limit: 20,
    })).map(plain);
    return rows.map((a: any) => ({
      id: String(a.id), startTime: iso(a.startTime), endTime: iso(a.endTime), customer: a.customer?.firstName || 'Customer',
      services: (a.appointmentServices || []).map((l: any) => l.service?.name).filter(Boolean),
    }));
  }

  async clockOutCheck(ctx: any) {
    // A read before the clock-out confirmation: no QR code is consumed here.
    const id = await this.identity(ctx, 'view');
    return { upcomingAppointments: await this.upcomingAppointments(id.staff.id) };
  }

  async clockOut(ctx: any, input: { endBreak?: unknown }) {
    const id = await this.identity(ctx, 'clock_out');
    const staffId = id.staff.id;
    const settings = await this.settings();
    const transaction = await this.db.sequelize.transaction();
    let closedId: string | null = null;
    try {
      await this.lockStaff(staffId, transaction);
      const open = await this.openSession(staffId, transaction);
      if (!open) {
        await transaction.commit();
        return { ...(await this.stateFor(id.staff)), already: true };
      }
      const a = plain(open);
      const now = new Date();
      const activeBreak = await this.model('employeeAttendanceBreaks').findOne({ where: { attendanceId: a.id, endedAt: null }, transaction });
      if (activeBreak && input.endBreak !== true) throw new AttendanceError('on_break', 'You are on a break. Confirm to end the break and clock out.', 409);
      if (activeBreak) {
        await activeBreak.update({ endedAt: now, openKey: null, durationMinutes: toMinutes(now.getTime() - new Date(activeBreak.get('startedAt')).getTime()) }, { transaction });
        await this.event({ attendanceId: a.id, staffId, action: 'break_end', actorUserId: id.user.id, actorLabel: id.user.label, after: { endedAt: now, withClockOut: true } }, transaction);
      }
      const values = await this.closeValues(a, now, settings, transaction);
      await open.update({ ...values, clockOutAt: now, status: 'clocked_out', openKey: null }, { transaction });
      await this.onsite.record(id.evidence, staffId, 'clock_out', a.id, transaction, id.user);
      await this.event({ attendanceId: a.id, staffId, action: 'clock_out', actorUserId: id.user.id, actorLabel: id.user.label, after: { clockOutAt: now, ...values } }, transaction);
      await transaction.commit();
      closedId = String(a.id);
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
    this.afterClockOut(closedId).catch((e) => this.app.logger.warn('attendance: clock-out notices failed', { error: e?.message }));
    return await this.stateFor(id.staff);
  }

  /**
   * Metrics of a session closing at `end`, plus extra time for its shift: total worked across all sessions of
   * the shift minus the scheduled time, held on the latest session (earlier sessions of the shift get 0).
   */
  private async closeValues(a: any, end: Date, settings: AttendanceSettings, transaction: any) {
    const breaks = await this.breaksOf([a.id], transaction);
    const m = sessionMetrics({ clockInAt: a.clockInAt, clockOutAt: end, breaks, now: end.getTime() });
    const dep = a.scheduledEndAt ? departure(end, a.scheduledEndAt, settings.earlyGraceMinutes) : { isEarlyDeparture: false, earlyDepartureMinutes: 0 };
    let extra = toMinutes(m.workedMs);
    if (a.shiftId) {
      const siblings = (await this.model('employeeAttendance').findAll({ where: { shiftId: a.shiftId }, transaction })).map(plain).filter((s: any) => String(s.id) !== String(a.id) && s.clockOutAt);
      const total = siblings.reduce((sum: number, s: any) => sum + (s.workedMinutes || 0) * MINUTE, 0) + m.workedMs;
      extra = extraMinutes(total, a.scheduledStartAt, a.scheduledEndAt);
      if (siblings.length) await this.model('employeeAttendance').update({ extraMinutes: 0, hasExtraTime: false }, { where: { id: siblings.map((s: any) => s.id) }, transaction });
    }
    return {
      grossMinutes: toMinutes(m.grossMs), breakMinutes: toMinutes(m.breakMs), workedMinutes: toMinutes(m.workedMs),
      ...dep, extraMinutes: extra, hasExtraTime: extra > 0,
    };
  }

  // ------------------------------------------------------------------ breaks

  async startBreak(ctx: any) {
    const id = await this.identity(ctx, 'break_start');
    const transaction = await this.db.sequelize.transaction();
    try {
      await this.lockStaff(id.staff.id, transaction);
      const open = await this.openSession(id.staff.id, transaction);
      if (!open) throw new AttendanceError('not_clocked_in', 'Clock in before starting a break.', 409);
      if (open.get('status') === 'on_break') {
        await transaction.commit();
        return { ...(await this.stateFor(id.staff)), already: true };
      }
      const now = new Date();
      await this.repo('employeeAttendanceBreaks').create({ values: { attendanceId: open.get('id'), staffId: id.staff.id, startedAt: now, breakType: 'break', openKey: String(open.get('id')) }, transaction });
      await open.update({ status: 'on_break' }, { transaction });
      await this.onsite.record(id.evidence, id.staff.id, 'break_start', open.get('id'), transaction, id.user);
      await this.event({ attendanceId: open.get('id'), staffId: id.staff.id, action: 'break_start', actorUserId: id.user.id, actorLabel: id.user.label, after: { startedAt: now } }, transaction);
      await transaction.commit();
    } catch (error: any) {
      await transaction.rollback();
      if (error?.name === 'SequelizeUniqueConstraintError') return { ...(await this.stateFor(id.staff)), already: true };
      throw error;
    }
    return await this.stateFor(id.staff);
  }

  async endBreak(ctx: any) {
    const id = await this.identity(ctx, 'break_end');
    const transaction = await this.db.sequelize.transaction();
    try {
      await this.lockStaff(id.staff.id, transaction);
      const open = await this.openSession(id.staff.id, transaction);
      const active = open ? await this.model('employeeAttendanceBreaks').findOne({ where: { attendanceId: open.get('id'), endedAt: null }, transaction }) : null;
      if (!open || !active) {
        await transaction.commit();
        return { ...(await this.stateFor(id.staff)), already: true };
      }
      const now = new Date();
      await active.update({ endedAt: now, openKey: null, durationMinutes: toMinutes(now.getTime() - new Date(active.get('startedAt')).getTime()) }, { transaction });
      await open.update({ status: open.get('missedClockOut') ? 'incomplete' : 'clocked_in' }, { transaction });
      await this.onsite.record(id.evidence, id.staff.id, 'break_end', open.get('id'), transaction, id.user);
      await this.event({ attendanceId: open.get('id'), staffId: id.staff.id, action: 'break_end', actorUserId: id.user.id, actorLabel: id.user.label, after: { endedAt: now } }, transaction);
      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
    return await this.stateFor(id.staff);
  }

  // ------------------------------------------------------------------ history and correction requests

  async history(ctx: any, input: { period?: unknown; from?: unknown; to?: unknown }) {
    const id = await this.identity(ctx, 'view');
    const { timeZone } = await this.businessHours();
    const range = periodDates(String(input.period || 'week'), localDate(Date.now(), timeZone), input.from, input.to);
    const rows = (await this.model('employeeAttendance').findAll({ where: { staffId: id.staff.id }, order: [['clockInAt', 'DESC']] })).map(plain)
      .filter((r: any) => String(r.workDate) >= range.from && String(r.workDate) <= range.to);
    const breaks = await this.breaksOf(rows.map((r: any) => r.id));
    const sessions = rows.map((r: any) => this.present(r, breaks));
    const requests = (await this.repo('attendanceCorrectionRequests').find({ filter: { staffId: id.staff.id }, sort: ['-submittedAt'], limit: 20 })).map(plain);
    return {
      range, timeZone, sessions,
      totals: { workedMinutes: sessions.reduce((a: number, s: any) => a + (s.workedMinutes || 0), 0), breakMinutes: sessions.reduce((a: number, s: any) => a + (s.breakMinutes || 0), 0) },
      requests: requests.map((q: any) => this.presentRequest(q)),
    };
  }

  private presentRequest(q: any, staffName?: string) {
    return {
      id: String(q.id), staffName, type: q.type, typeLabel: LABELS[q.type] || q.type, attendanceId: q.attendanceId ? String(q.attendanceId) : null,
      proposedClockInAt: iso(q.proposedClockInAt), proposedClockOutAt: iso(q.proposedClockOutAt), proposedBreakStartAt: iso(q.proposedBreakStartAt), proposedBreakEndAt: iso(q.proposedBreakEndAt),
      reason: q.reason, submittedAt: iso(q.submittedAt), status: q.status, reviewedBy: q.reviewedByLabel || null, reviewedAt: iso(q.reviewedAt), response: q.response || null,
    };
  }

  private parseTime(v: unknown, label: string) {
    if (v === undefined || v === null || v === '') return null;
    const d = new Date(String(v));
    if (Number.isNaN(d.getTime())) throw new AttendanceError('validation', `${label} is not a valid date and time.`);
    if (d.getTime() > Date.now() + MINUTE) throw new AttendanceError('validation', `${label} cannot be in the future.`);
    if (d.getTime() < Date.now() - 400 * 24 * 3600 * 1000) throw new AttendanceError('validation', `${label} is too far in the past.`);
    return d;
  }

  async requestCorrection(ctx: any, input: any) {
    const id = await this.identity(ctx, 'request_correction');
    const type = String(input?.type || '');
    if (!CORRECTION_TYPES.includes(type)) throw new AttendanceError('validation', 'Choose what needs correcting.');
    const reason = typeof input?.reason === 'string' ? input.reason.trim().slice(0, 1000) : '';
    if (reason.length < 3) throw new AttendanceError('validation', 'Please explain the correction.');
    const values: any = {
      staffId: id.staff.id, type, reason, submittedAt: new Date(), status: 'pending', requestedByUserId: id.user.id,
      proposedClockInAt: this.parseTime(input.proposedClockInAt, 'Clock-in time'),
      proposedClockOutAt: this.parseTime(input.proposedClockOutAt, 'Clock-out time'),
      proposedBreakStartAt: this.parseTime(input.proposedBreakStartAt, 'Break start'),
      proposedBreakEndAt: this.parseTime(input.proposedBreakEndAt, 'Break end'),
    };
    if (input.attendanceId) {
      const a = plain(await this.repo('employeeAttendance').findOne({ filterByTk: String(input.attendanceId) }));
      if (!a || String(a.staffId) !== String(id.staff.id)) throw new AttendanceError('not_found', 'That attendance record was not found.', 404);
      values.attendanceId = a.id;
    }
    if (input.breakId) {
      const b = plain(await this.repo('employeeAttendanceBreaks').findOne({ filterByTk: String(input.breakId) }));
      if (!b || String(b.staffId) !== String(id.staff.id)) throw new AttendanceError('not_found', 'That break was not found.', 404);
      values.breakId = b.id;
    }
    const needs: Record<string, string[]> = {
      forgot_clock_in: ['proposedClockInAt', 'proposedClockOutAt'], missing_record: ['proposedClockInAt', 'proposedClockOutAt'],
      forgot_clock_out: ['attendanceId', 'proposedClockOutAt'], wrong_clock_out: ['attendanceId', 'proposedClockOutAt'],
      wrong_clock_in: ['attendanceId', 'proposedClockInAt'], wrong_break: ['attendanceId', 'proposedBreakStartAt', 'proposedBreakEndAt'],
    };
    for (const k of needs[type]) if (!values[k]) throw new AttendanceError('validation', k === 'attendanceId' ? 'Choose the attendance record to correct.' : 'Enter the correct times.');
    if (values.proposedClockInAt && values.proposedClockOutAt && values.proposedClockOutAt <= values.proposedClockInAt) throw new AttendanceError('validation', 'Clock-out must be after clock-in.');
    if (values.proposedBreakStartAt && values.proposedBreakEndAt && values.proposedBreakEndAt <= values.proposedBreakStartAt) throw new AttendanceError('validation', 'The break must end after it starts.');
    const created = plain(await this.repo('attendanceCorrectionRequests').create({ values }));
    await this.event({ attendanceId: values.attendanceId || null, staffId: id.staff.id, requestId: created.id, action: 'request_submitted', actorUserId: id.user.id, actorLabel: id.user.label, reason, after: { type } });
    const settings = await this.settings();
    await this.notify(await this.managerUserIds(), 'Attendance correction request', `${name(id.staff)} asked for a correction: ${LABELS[type]}. Reason: ${reason}`, settings.managementLink, `att-request:${created.id}`)
      .catch(() => undefined);
    return { request: this.presentRequest(created) };
  }

  // ------------------------------------------------------------------ management

  private async staffNames() {
    const rows = (await this.repo('staff').find({ fields: ['id', 'firstName', 'lastName', 'active', 'userId'] })).map(plain);
    return new Map<string, any>(rows.map((s: any) => [String(s.id), s]));
  }

  private async filtered(input: any) {
    const { timeZone } = await this.businessHours();
    const today = localDate(Date.now(), timeZone);
    const from = /^\d{4}-\d{2}-\d{2}$/.test(String(input.from || '')) ? String(input.from) : today;
    const to = /^\d{4}-\d{2}-\d{2}$/.test(String(input.to || '')) ? String(input.to) : from;
    const staffMap = await this.staffNames();
    const where: any = { workDate: { [Op.between]: [from, to] } };
    if (input.staffId) where.staffId = String(input.staffId);
    if (input.status && ['clocked_in', 'on_break', 'clocked_out', 'incomplete'].includes(String(input.status))) where.status = String(input.status);
    const indicator: Record<string, string> = { late: 'isLate', earlyDeparture: 'isEarlyDeparture', extraTime: 'hasExtraTime', unscheduled: 'isUnscheduled', missedClockOut: 'missedClockOut', corrected: 'corrected' };
    if (input.indicator && indicator[String(input.indicator)]) where[indicator[String(input.indicator)]] = true;
    if (input.scheduled === 'scheduled') where.isUnscheduled = false;
    if (input.scheduled === 'unscheduled') where.isUnscheduled = true;
    let rows = (await this.model('employeeAttendance').findAll({ where })).map(plain);
    const q = String(input.search || '').trim().toLowerCase();
    if (q) rows = rows.filter((r: any) => name(staffMap.get(String(r.staffId))).toLowerCase().includes(q));
    const breaks = await this.breaksOf(rows.map((r: any) => r.id));
    const list = rows.map((r: any) => ({ ...this.present(r, breaks), staffId: String(r.staffId), staffName: name(staffMap.get(String(r.staffId))) }));
    const sortable: Record<string, (r: any) => any> = {
      staffName: (r) => r.staffName.toLowerCase(), workDate: (r) => r.workDate, clockInAt: (r) => r.clockInAt, clockOutAt: (r) => r.clockOutAt || '',
      workedMinutes: (r) => r.workedMinutes || 0, breakMinutes: (r) => r.breakMinutes || 0, lateMinutes: (r) => r.lateMinutes, earlyDepartureMinutes: (r) => r.earlyDepartureMinutes, extraMinutes: (r) => r.extraMinutes, status: (r) => r.status,
    };
    const key = sortable[String(input.sort)] ? String(input.sort) : 'clockInAt';
    const dir = input.order === 'asc' ? 1 : -1;
    list.sort((a: any, b: any) => (sortable[key](a) > sortable[key](b) ? dir : sortable[key](a) < sortable[key](b) ? -dir : 0));
    return { from, to, list };
  }

  async list(ctx: any, input: any) {
    this.assertManager(ctx);
    const { from, to, list } = await this.filtered(input || {});
    const pageSize = Math.min(100, Math.max(5, Number(input?.pageSize) || 20));
    const page = Math.max(1, Number(input?.page) || 1);
    const staff = [...(await this.staffNames()).values()].map((s: any) => ({ id: String(s.id), name: name(s) })).sort((a, b) => a.name.localeCompare(b.name));
    return { from, to, total: list.length, page, pageSize, items: list.slice((page - 1) * pageSize, page * pageSize), staff };
  }

  async exportCsv(ctx: any, input: any) {
    this.assertManager(ctx);
    const { timeZone } = await this.businessHours();
    const { from, to, list } = await this.filtered(input || {});
    const fmt = (v: string | null) => (v ? new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(v)) : '');
    const csv = toCsv(
      ['Employee', 'Work date', 'Scheduled start', 'Scheduled end', 'Clock in', 'Clock out', 'Break minutes', 'Worked minutes', 'Late minutes', 'Early departure minutes', 'Extra minutes', 'Status', 'Late', 'Early departure', 'Extra time', 'Unscheduled', 'Missed clock-out', 'Corrected'],
      list.map((r: any) => [r.staffName, r.workDate, fmt(r.scheduledStartAt), fmt(r.scheduledEndAt), fmt(r.clockInAt), fmt(r.clockOutAt), r.breakMinutes, r.workedMinutes, r.lateMinutes, r.earlyDepartureMinutes, r.extraMinutes, r.status,
        r.indicators.late ? 'yes' : '', r.indicators.earlyDeparture ? 'yes' : '', r.indicators.extraTime ? 'yes' : '', r.indicators.unscheduled ? 'yes' : '', r.indicators.missedClockOut ? 'yes' : '', r.indicators.corrected ? 'yes' : '']),
    );
    return { filename: `attendance_${from}_${to}.csv`, csv };
  }

  async summary(ctx: any, input: any) {
    this.assertManager(ctx);
    const { timeZone } = await this.businessHours();
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(input?.date || '')) ? String(input.date) : localDate(Date.now(), timeZone);
    const dayStart = atBusinessTime(date, '00:00', timeZone);
    const dayEnd = atBusinessTime(addDays(date, 1), '00:00', timeZone);
    const staffMap = await this.staffNames();
    const shifts = (await this.repo('employeeShifts').find({ filter: { startTime: { $lt: dayEnd }, endTime: { $gt: dayStart }, status: { $notIn: ['cancelled', 'onLeave'] } }, fields: ['id', 'staffId'] })).map(plain);
    const sessions = (await this.model('employeeAttendance').findAll({ where: { workDate: date } })).map(plain);
    const open = (await this.model('employeeAttendance').findAll({ where: { status: OPEN_STATUSES } })).map(plain);
    const flags = (await this.model('attendanceShiftFlags').findAll({ where: { workDate: date } })).map(plain);
    const breaks = await this.breaksOf(sessions.map((s: any) => s.id));
    const worked = sessions.reduce((a: number, s: any) => a + (this.present(s, breaks).workedMinutes || 0), 0);
    const openIds = new Set(open.map((s: any) => String(s.staffId)));
    const withSessions = new Set(sessions.map((s: any) => String(s.staffId)));
    const pending = await this.repo('attendanceCorrectionRequests').count({ filter: { status: 'pending' } });
    return {
      date,
      cards: {
        scheduledEmployees: new Set(shifts.map((s: any) => String(s.staffId))).size,
        clockedIn: open.filter((s: any) => s.status !== 'on_break').length,
        onBreak: open.filter((s: any) => s.status === 'on_break').length,
        clockedOut: [...withSessions].filter((id) => !openIds.has(id)).length,
        lateArrivals: sessions.filter((s: any) => s.isLate).length,
        missedClockIns: flags.filter((f: any) => f.kind === 'missed_clock_in').length,
        missedClockOuts: sessions.filter((s: any) => s.missedClockOut).length + open.filter((s: any) => s.missedClockOut && String(s.workDate) !== date).length,
        absent: flags.filter((f: any) => f.kind === 'absent').length,
        workedMinutes: worked,
        pendingRequests: pending,
      },
      exceptions: flags.map((f: any) => ({ id: String(f.id), kind: f.kind, staffName: name(staffMap.get(String(f.staffId))), scheduledStartAt: iso(f.scheduledStartAt), scheduledEndAt: iso(f.scheduledEndAt), resolved: !!f.resolvedAt })),
    };
  }

  async requests(ctx: any, input: any) {
    this.assertManager(ctx);
    const staffMap = await this.staffNames();
    const status = ['pending', 'approved', 'rejected'].includes(String(input?.status)) ? String(input.status) : 'pending';
    const rows = (await this.repo('attendanceCorrectionRequests').find({ filter: { status }, sort: ['-submittedAt'], limit: 100 })).map(plain);
    return { items: rows.map((q: any) => this.presentRequest(q, name(staffMap.get(String(q.staffId))))) };
  }

  async auditTrail(ctx: any, input: any) {
    this.assertManager(ctx);
    if (!input?.attendanceId) throw new AttendanceError('validation', 'Choose an attendance record.');
    const rows = (await this.repo('attendanceEvents').find({ filter: { attendanceId: String(input.attendanceId) }, sort: ['createdAt'] })).map(plain);
    return { items: rows.map((e: any) => ({ action: e.action, actor: e.actorLabel, reason: e.reason, before: e.before, after: e.after, at: iso(e.createdAt) })) };
  }

  /**
   * Applies a correction (direct by a manager, or an approved request). Original timestamps are kept the first
   * time they change, every change is in the audit trail, metrics are recalculated, and the corrected session
   * may not overlap another session of the same employee.
   */
  private async applyCorrection(actor: { id: any; label: string }, input: { attendanceId?: any; staffId?: any; clockInAt?: Date | null; clockOutAt?: Date | null; breakId?: any; breakStartAt?: Date | null; breakEndAt?: Date | null; reason: string; requestId?: any }) {
    const settings = await this.settings();
    const { timeZone } = await this.businessHours();
    const transaction = await this.db.sequelize.transaction();
    try {
      let record: any = null;
      let staffId = input.staffId;
      if (input.attendanceId) {
        record = await this.model('employeeAttendance').findByPk(String(input.attendanceId), { transaction });
        if (!record) throw new AttendanceError('not_found', 'Attendance record not found.', 404);
        staffId = record.get('staffId');
      }
      if (!staffId) throw new AttendanceError('validation', 'Choose the employee.');
      await this.lockStaff(staffId, transaction);
      if (record) await record.reload({ transaction });
      const before = record ? plain(record) : null;
      const clockIn = input.clockInAt || (before ? new Date(before.clockInAt) : null);
      const clockOut = input.clockOutAt !== undefined && input.clockOutAt !== null ? input.clockOutAt : before?.clockOutAt ? new Date(before.clockOutAt) : null;
      if (!clockIn) throw new AttendanceError('validation', 'A clock-in time is required.');
      if (!record && !clockOut) throw new AttendanceError('validation', 'A missing record needs both clock-in and clock-out times.');
      if (clockOut && clockOut <= clockIn) throw new AttendanceError('validation', 'Clock-out must be after clock-in.');
      // No overlap with the employee's other sessions.
      const others = (await this.model('employeeAttendance').findAll({ where: { staffId }, transaction })).map(plain).filter((s: any) => !record || String(s.id) !== String(record.get('id')));
      const endMs = (clockOut || new Date()).getTime();
      const clash = others.find((s: any) => new Date(s.clockInAt).getTime() < endMs && (s.clockOutAt ? new Date(s.clockOutAt).getTime() : Date.now()) > clockIn.getTime());
      if (clash) throw new AttendanceError('overlap', `These times overlap another attendance session (${new Date(clash.clockInAt).toISOString()}).`, 409);

      if (!record) {
        const shifts = (await this.model('employeeShifts').findAll({ where: { staffId }, transaction })).map(plain)
          .filter((s: any) => new Date(s.endTime).getTime() > clockIn.getTime() && new Date(s.startTime).getTime() - settings.shiftMatchMinutes * MINUTE <= clockIn.getTime());
        const shift = pickShift(shifts, clockIn.getTime(), settings.shiftMatchMinutes);
        record = await this.repo('employeeAttendance').create({
          values: { staffId, shiftId: shift?.id ?? null, workDate: localDate(clockIn, timeZone), clockInAt: clockIn, clockOutAt: clockOut, scheduledStartAt: shift?.startTime ?? null, scheduledEndAt: shift?.endTime ?? null, status: 'clocked_out', isUnscheduled: !shift, source: 'correction', corrected: true, verification: { method: 'correction', by: actor.label } },
          transaction,
        });
      }
      const a = plain(record);
      // Break correction (existing break, or a new break when none is given).
      if (input.breakStartAt && input.breakEndAt) {
        if (input.breakStartAt < clockIn || (clockOut && input.breakEndAt > clockOut)) throw new AttendanceError('validation', 'The break must be inside the attendance session.');
        const sessionBreaks = await this.breaksOf([a.id], transaction);
        const otherBreaks = sessionBreaks.filter((b: any) => String(b.id) !== String(input.breakId || ''));
        if (otherBreaks.some((b: any) => new Date(b.startedAt) < input.breakEndAt! && (b.endedAt ? new Date(b.endedAt) : new Date()) > input.breakStartAt!)) throw new AttendanceError('overlap', 'This break overlaps another break.', 409);
        const duration = toMinutes(input.breakEndAt.getTime() - input.breakStartAt.getTime());
        if (input.breakId) {
          const b = await this.model('employeeAttendanceBreaks').findByPk(String(input.breakId), { transaction });
          if (!b || String(b.get('attendanceId')) !== String(a.id)) throw new AttendanceError('not_found', 'Break not found.', 404);
          await b.update({ originalStartedAt: b.get('originalStartedAt') || b.get('startedAt'), originalEndedAt: b.get('originalEndedAt') || b.get('endedAt'), startedAt: input.breakStartAt, endedAt: input.breakEndAt, durationMinutes: duration, openKey: null }, { transaction });
        } else {
          await this.repo('employeeAttendanceBreaks').create({ values: { attendanceId: a.id, staffId, startedAt: input.breakStartAt, endedAt: input.breakEndAt, durationMinutes: duration, breakType: 'break' }, transaction });
        }
      }
      // Recalculate: arrival for the first session of the shift, departure/extra when closed.
      const shiftSessions = a.shiftId ? (await this.model('employeeAttendance').findAll({ where: { shiftId: a.shiftId }, transaction })).map(plain) : [];
      const firstOfShift = !a.shiftId || !shiftSessions.some((s: any) => String(s.id) !== String(a.id) && new Date(s.clockInAt) < clockIn);
      const arr = a.scheduledStartAt && firstOfShift ? arrival(clockIn, a.scheduledStartAt, settings.lateGraceMinutes) : { isLate: false, lateMinutes: 0, earlyArrivalMinutes: 0 };
      const values: any = {
        clockInAt: clockIn, workDate: localDate(clockIn, timeZone), ...arr, corrected: true,
        originalClockInAt: before ? before.originalClockInAt || before.clockInAt : null,
        originalClockOutAt: before ? before.originalClockOutAt || before.clockOutAt : null,
      };
      if (clockOut) {
        Object.assign(values, await this.closeValues({ ...a, clockInAt: clockIn }, clockOut, settings, transaction), { clockOutAt: clockOut, status: 'clocked_out', openKey: null, missedClockOut: before?.missedClockOut || false });
        const stillOpenBreak = await this.model('employeeAttendanceBreaks').findOne({ where: { attendanceId: a.id, endedAt: null }, transaction });
        if (stillOpenBreak) await stillOpenBreak.update({ endedAt: clockOut, openKey: null, durationMinutes: toMinutes(clockOut.getTime() - new Date(stillOpenBreak.get('startedAt')).getTime()) }, { transaction });
        if (stillOpenBreak) Object.assign(values, await this.closeValues({ ...a, clockInAt: clockIn }, clockOut, settings, transaction));
      }
      await record.update(values, { transaction });
      await this.event({ attendanceId: a.id, staffId, requestId: input.requestId || null, action: 'correction', actorUserId: actor.id, actorLabel: actor.label, reason: input.reason, before, after: plain(await record.reload({ transaction })) }, transaction);
      await transaction.commit();
      if (a.shiftId) await this.model('attendanceShiftFlags').update({ resolvedAt: new Date() }, { where: { shiftId: a.shiftId, resolvedAt: null } });
      return String(a.id);
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }

  async correct(ctx: any, input: any) {
    this.assertManager(ctx);
    const reason = typeof input?.reason === 'string' ? input.reason.trim().slice(0, 1000) : '';
    if (reason.length < 3) throw new AttendanceError('validation', 'A reason is required for every correction.');
    const u = ctx.state.currentUser;
    const actor = { id: u.id, label: u.nickname || u.username || u.email || `User ${u.id}` };
    const id = await this.applyCorrection(actor, {
      attendanceId: input.attendanceId || null, staffId: input.staffId || null, reason,
      clockInAt: this.parseTime(input.clockInAt, 'Clock-in time'), clockOutAt: this.parseTime(input.clockOutAt, 'Clock-out time'),
      breakId: input.breakId || null, breakStartAt: this.parseTime(input.breakStartAt, 'Break start'), breakEndAt: this.parseTime(input.breakEndAt, 'Break end'),
    });
    return { attendanceId: id };
  }

  async review(ctx: any, input: any) {
    this.assertManager(ctx);
    const u = ctx.state.currentUser;
    const actor = { id: u.id, label: u.nickname || u.username || u.email || `User ${u.id}` };
    const decision = input?.decision === 'approve' ? 'approved' : input?.decision === 'reject' ? 'rejected' : null;
    if (!decision) throw new AttendanceError('validation', 'Choose approve or reject.');
    const response = typeof input?.response === 'string' ? input.response.trim().slice(0, 1000) : '';
    if (decision === 'rejected' && response.length < 3) throw new AttendanceError('validation', 'Please give the employee a reason for the rejection.');
    const request = plain(await this.repo('attendanceCorrectionRequests').findOne({ filterByTk: String(input.requestId || '') }));
    if (!request) throw new AttendanceError('not_found', 'Request not found.', 404);
    if (request.status !== 'pending') return { request: this.presentRequest(request), already: true };
    const ownStaff = plain(await this.repo('staff').findOne({ filter: { userId: u.id }, fields: ['id'] }));
    if (String(request.requestedByUserId) === String(u.id) || (ownStaff && String(ownStaff.id) === String(request.staffId))) {
      throw new AttendanceError('forbidden', 'You cannot review your own correction request.', 403);
    }
    let resultId: string | null = null;
    if (decision === 'approved') {
      const t = request.type;
      resultId = await this.applyCorrection(actor, {
        requestId: request.id, reason: `Approved request: ${LABELS[t]}. ${request.reason}`,
        attendanceId: ['forgot_clock_in', 'missing_record'].includes(t) ? null : request.attendanceId,
        staffId: request.staffId,
        clockInAt: ['forgot_clock_in', 'missing_record', 'wrong_clock_in'].includes(t) ? request.proposedClockInAt : null,
        clockOutAt: ['forgot_clock_in', 'missing_record', 'forgot_clock_out', 'wrong_clock_out'].includes(t) ? request.proposedClockOutAt : null,
        breakId: t === 'wrong_break' ? request.breakId : null,
        breakStartAt: t === 'wrong_break' ? request.proposedBreakStartAt : null,
        breakEndAt: t === 'wrong_break' ? request.proposedBreakEndAt : null,
      });
    }
    // Compare-and-set: two reviewers at once can't both decide.
    const [won] = await this.model('attendanceCorrectionRequests').update(
      { status: decision, reviewedById: actor.id, reviewedByLabel: actor.label, reviewedAt: new Date(), response: response || null, resultAttendanceId: resultId },
      { where: { id: request.id, status: 'pending' } },
    );
    if (!won) return { request: this.presentRequest(request), already: true };
    await this.event({ attendanceId: resultId || request.attendanceId || null, staffId: request.staffId, requestId: request.id, action: decision === 'approved' ? 'request_approved' : 'request_rejected', actorUserId: actor.id, actorLabel: actor.label, reason: response || null });
    const staff = plain(await this.repo('staff').findOne({ filterByTk: request.staffId, fields: ['userId'] }));
    const settings = await this.settings();
    if (staff?.userId) {
      await this.notify([Number(staff.userId)], decision === 'approved' ? 'Attendance correction approved' : 'Attendance correction rejected',
        `${LABELS[request.type]}: ${decision}${response ? `. ${response}` : '.'}`, settings.employeeLink, `att-review:${request.id}`).catch(() => undefined);
    }
    const fresh = plain(await this.repo('attendanceCorrectionRequests').findOne({ filterByTk: request.id }));
    return { request: this.presentRequest(fresh) };
  }

  async getSettings(ctx: any) {
    this.assertManager(ctx);
    return readSettings(await this.settingsRow());
  }

  async updateSettings(ctx: any, input: any) {
    this.assertManager(ctx);
    const row = await this.settingsRow();
    const next = readSettings({ ...row, ...input });
    const values: any = {};
    for (const k of ['lateGraceMinutes', 'earlyGraceMinutes', 'missedClockInMinutes', 'missedClockOutMinutes', 'shiftMatchMinutes', 'notifyRoutine'] as const) if (input && k in input) values[k] = next[k];
    if (row.id) await this.repo('attendanceSettings').update({ filterByTk: row.id, values });
    const u = ctx.state.currentUser;
    await this.event({ action: 'settings_changed', actorUserId: u.id, actorLabel: u.nickname || u.username, before: readSettings(row), after: next });
    return next;
  }

  // ------------------------------------------------------------------ statistics

  async stats(ctx: any, input: any) {
    const manager = this.isManager(ctx);
    let staffIds: string[];
    const staffMap = await this.staffNames();
    if (manager) {
      staffIds = input?.staffId && input.staffId !== 'all' ? [String(input.staffId)] : [...staffMap.values()].filter((s: any) => ['active', true, 'onLeave'].includes(s.active)).map((s: any) => String(s.id));
    } else {
      const id = await this.identity(ctx, 'view');
      staffIds = [String(id.staff.id)];
    }
    const { timeZone } = await this.businessHours();
    const today = localDate(Date.now(), timeZone);
    const from = /^\d{4}-\d{2}-\d{2}$/.test(String(input?.from || '')) ? String(input.from) : addDays(today, -29);
    const to = /^\d{4}-\d{2}-\d{2}$/.test(String(input?.to || '')) ? String(input.to) : today;
    const start = atBusinessTime(from, '00:00', timeZone);
    const end = atBusinessTime(addDays(to, 1), '00:00', timeZone);
    const since = await this.trackingSince();
    const shifts = (await this.repo('employeeShifts').find({ filter: { staffId: { $in: staffIds }, startTime: { $gte: start, $lt: end } }, fields: ['id', 'staffId', 'startTime', 'endTime', 'status'] })).map(plain)
      .filter((s: any) => new Date(s.startTime).getTime() >= since);
    const sessions = (await this.model('employeeAttendance').findAll({ where: { staffId: staffIds, workDate: { [Op.between]: [from, to] } } })).map(plain);
    const now = Date.now();
    const rows = staffIds.map((sid) => ({
      staffId: sid, name: name(staffMap.get(sid)),
      ...attendanceStats(shifts.filter((s: any) => String(s.staffId) === sid), sessions.filter((s: any) => String(s.staffId) === sid), now),
    }));
    const all = attendanceStats(shifts, sessions, now);
    return { from, to, perEmployee: rows, total: manager ? all : rows[0] };
  }

  // ------------------------------------------------------------------ notifications

  async managerUserIds(): Promise<number[]> {
    const rows = await this.repo('rolesUsers').find({ filter: { roleName: { $in: ['admin', 'manager'] } } });
    const ids: number[] = rows.map((r: any) => Number(r.get('userId'))).filter((n: number) => Number.isFinite(n));
    return [...new Set(ids)];
  }

  private async channel(): Promise<string | null> {
    const repo = this.repo('notificationChannels');
    if (!repo) return null;
    const existing = await repo.findOne({ filter: { notificationType: 'in-app-message' }, sort: ['createdAt'] });
    if (existing) return String(existing.get('name'));
    await repo.create({ values: { name: 'attendance-in-app', title: 'In-app messages', notificationType: 'in-app-message', options: {}, description: 'CRM notifications' } });
    return 'attendance-in-app';
  }

  async notify(userIds: number[], title: string, content: string, url: string, key: string) {
    if (!userIds.length) return;
    const channelName = await this.channel();
    const manager: any = this.app.pm.get(PluginNotificationManagerServer as any);
    if (!channelName || !manager?.send) return;
    await manager.send({ channelName, triggerFrom: 'attendance', message: { title, content, options: { url, attendanceKey: key } }, receivers: { type: 'userId', value: userIds } });
  }

  private async fmt(v: any) {
    const { timeZone } = await this.businessHours();
    return new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(v));
  }

  /** Once per notice kind and session (compare-and-set on the *NotifiedAt column). */
  private async claim(attendanceId: any, column: string) {
    const [won] = await this.model('employeeAttendance').update({ [column]: new Date() }, { where: { id: attendanceId, [column]: null } });
    return won > 0;
  }

  private async appointmentsNote(staffId: any, until?: Date) {
    const upcoming = await this.upcomingAppointments(staffId, until);
    return { upcoming, note: upcoming.length ? ` ${upcoming.length} upcoming appointment${upcoming.length > 1 ? 's' : ''} today (next ${await this.fmt(upcoming[0].startTime)}).` : '' };
  }

  async afterClockIn(attendanceId: string) {
    const a = plain(await this.repo('employeeAttendance').findOne({ filterByTk: attendanceId }));
    if (!a) return;
    const staff = plain(await this.repo('staff').findOne({ filterByTk: a.staffId, fields: ['firstName', 'lastName'] }));
    const settings = await this.settings();
    const managers = await this.managerUserIds();
    if (a.isLate && (await this.claim(a.id, 'lateNotifiedAt'))) {
      const { note } = await this.appointmentsNote(a.staffId);
      await this.notify(managers, 'Late arrival', `${name(staff)} clocked in ${a.lateMinutes} min late (shift ${await this.fmt(a.scheduledStartAt)}).${note}`, settings.managementLink, `att-late:${a.id}`);
    } else if (a.isUnscheduled && (await this.claim(a.id, 'unscheduledNotifiedAt'))) {
      await this.notify(managers, 'Unscheduled attendance', `${name(staff)} clocked in at ${await this.fmt(a.clockInAt)} without a scheduled shift. Please review.`, settings.managementLink, `att-unscheduled:${a.id}`);
    } else if (settings.notifyRoutine) {
      await this.notify(managers, 'Clock-in', `${name(staff)} clocked in at ${await this.fmt(a.clockInAt)}.`, settings.managementLink, `att-in:${a.id}`);
    }
  }

  async afterClockOut(attendanceId: string | null) {
    if (!attendanceId) return;
    const a = plain(await this.repo('employeeAttendance').findOne({ filterByTk: attendanceId }));
    if (!a) return;
    const staff = plain(await this.repo('staff').findOne({ filterByTk: a.staffId, fields: ['firstName', 'lastName'] }));
    const settings = await this.settings();
    const managers = await this.managerUserIds();
    const { upcoming, note } = await this.appointmentsNote(a.staffId);
    if ((a.isEarlyDeparture || upcoming.length) && (await this.claim(a.id, 'earlyDepartureNotifiedAt'))) {
      const what = a.isEarlyDeparture ? `left ${a.earlyDepartureMinutes} min before the end of the shift` : 'clocked out';
      await this.notify(managers, upcoming.length ? 'Clocked out with upcoming appointments' : 'Early departure', `${name(staff)} ${what} (${await this.fmt(a.clockOutAt)}).${note}`, settings.managementLink, `att-out:${a.id}`);
    } else if (settings.notifyRoutine) {
      await this.notify(managers, 'Clock-out', `${name(staff)} clocked out at ${await this.fmt(a.clockOutAt)}.`, settings.managementLink, `att-out-routine:${a.id}`);
    }
  }

  // ------------------------------------------------------------------ scheduled check

  /**
   * Run every 15 minutes by the "Attendance: check missed clock-ins and clock-outs" workflow. Never clocks anyone
   * out and never changes shifts or appointments; it only flags and notifies (once per flag). Shifts that started
   * before attendance tracking began are not flagged.
   */
  async scan(now = new Date()) {
    const settings = await this.settings();
    const { timeZone, close } = await this.businessHours();
    const managers = await this.managerUserIds();
    const staffMap = await this.staffNames();
    const counts = { missedClockIn: 0, absent: 0, missedClockOut: 0 };
    const nowMs = now.getTime();
    // Only shifts since attendance tracking started (the settings row's creation): no flood of flags for the past.
    const since = Math.max(nowMs - 2 * 24 * 3600 * 1000, await this.trackingSince());
    const shifts = (await this.repo('employeeShifts').find({
      filter: { startTime: { $gte: new Date(since), $lte: new Date(nowMs - settings.missedClockInMinutes * MINUTE) }, status: { $notIn: ['cancelled', 'onLeave'] } },
      fields: ['id', 'staffId', 'startTime', 'endTime', 'status'],
    })).map(plain).filter((s: any) => ['active', true].includes(staffMap.get(String(s.staffId))?.active));
    for (const shift of shifts) {
      const start = new Date(shift.startTime).getTime();
      const end = new Date(shift.endTime).getTime();
      const sessions = (await this.model('employeeAttendance').findAll({ where: { staffId: shift.staffId } })).map(plain)
        .filter((s: any) => String(s.shiftId) === String(shift.id) || (new Date(s.clockInAt).getTime() < end && (s.clockOutAt ? new Date(s.clockOutAt).getTime() : nowMs) > start - settings.shiftMatchMinutes * MINUTE));
      if (sessions.length) continue;
      const kinds = end <= nowMs ? ['missed_clock_in', 'absent'] : ['missed_clock_in'];
      for (const kind of kinds) {
        let created = false;
        try {
          await this.repo('attendanceShiftFlags').create({ values: { flagKey: `${shift.id}:${kind}`, shiftId: shift.id, staffId: shift.staffId, workDate: localDate(start, timeZone), kind, scheduledStartAt: shift.startTime, scheduledEndAt: shift.endTime, notifiedAt: new Date() } });
          created = true;
        } catch (error: any) {
          if (error?.name !== 'SequelizeUniqueConstraintError') throw error;
        }
        if (!created) continue;
        counts[kind === 'absent' ? 'absent' : 'missedClockIn'] += 1;
        const staff = staffMap.get(String(shift.staffId));
        await this.event({ staffId: shift.staffId, action: kind, actorLabel: 'Scheduled check', after: { shiftId: shift.id, scheduledStartAt: shift.startTime, scheduledEndAt: shift.endTime } });
        const { note } = kind === 'missed_clock_in' ? await this.appointmentsNote(shift.staffId, new Date(end)) : { note: '' };
        const title = kind === 'absent' ? 'Employee absent' : 'Missed clock-in';
        const text = kind === 'absent'
          ? `${name(staff)} did not clock in for the shift ${await this.fmt(shift.startTime)} – ${await this.fmt(shift.endTime)}.`
          : `${name(staff)} has not clocked in for the shift that started ${await this.fmt(shift.startTime)}.${note}`;
        await this.notify(managers, title, text, settings.managementLink, `att-${kind}:${shift.id}`).catch(() => undefined);
        if (staff?.userId && kind === 'missed_clock_in') {
          await this.notify([Number(staff.userId)], 'Did you forget to clock in?', `Your shift started ${await this.fmt(shift.startTime)}. Clock in now, or request a correction if you were working.`, settings.employeeLink, `att-mci-emp:${shift.id}`).catch(() => undefined);
        }
      }
    }
    // Missed clock-outs: open sessions past the shift end (or, unscheduled, past closing time) + detection period.
    const open = (await this.model('employeeAttendance').findAll({ where: { status: OPEN_STATUSES, missedClockOut: false } })).map(plain);
    for (const a of open) {
      const due = a.scheduledEndAt
        ? new Date(a.scheduledEndAt).getTime() + settings.missedClockOutMinutes * MINUTE
        : atBusinessTime(String(a.workDate), close, timeZone).getTime() + settings.missedClockOutMinutes * MINUTE;
      if (nowMs < due) continue;
      const [won] = await this.model('employeeAttendance').update({ missedClockOut: true, status: 'incomplete', missedClockOutNotifiedAt: new Date() }, { where: { id: a.id, missedClockOut: false } });
      if (!won) continue;
      counts.missedClockOut += 1;
      const staff = staffMap.get(String(a.staffId));
      await this.event({ attendanceId: a.id, staffId: a.staffId, action: 'missed_clock_out', actorLabel: 'Scheduled check', after: { due: new Date(due) } });
      await this.notify(managers, 'Missed clock-out', `${name(staff)} is still clocked in since ${await this.fmt(a.clockInAt)}${a.scheduledEndAt ? ` (shift ended ${await this.fmt(a.scheduledEndAt)})` : ''}. The session stays open until they clock out or it is corrected.`, settings.managementLink, `att-mco:${a.id}`).catch(() => undefined);
      if (staff?.userId) await this.notify([Number(staff.userId)], 'Still clocked in', `You are still clocked in since ${await this.fmt(a.clockInAt)}. Clock out, or request a correction with the time you finished.`, settings.employeeLink, `att-mco-emp:${a.id}`).catch(() => undefined);
    }
    // On-site verification upkeep: expired codes, log retention, offline kiosk notices.
    const onsite = await this.onsite.maintain(now).catch((e: any) => ({ error: e?.message || 'failed' }));
    return { ...counts, onsite };
  }
}
