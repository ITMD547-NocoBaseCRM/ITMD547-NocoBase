import { BookingRules, candidateStarts, readBookingRules, violatesBuffer } from './booking-rules';

type Period = { start: string; end: string };
type AvailabilitySettings = { timeZone: string; slotIntervalMinutes: number; defaultDurationMinutes: number };
type Range = { start: Date; end: Date };
type Snapshot = { settings: AvailabilitySettings; staff: any[]; shifts: any[]; overrides: any[]; leaves: any[]; appointments: any[] };
export type ShiftLeaveConflict = { leaveIds: Array<number | string>; staffName: string; period: string; message: string };

const DEFAULT_SETTINGS: AvailabilitySettings = {
  timeZone: 'America/Chicago',
  slotIntervalMinutes: 15,
  defaultDurationMinutes: 60,
};
const UNAVAILABLE_STATUSES = ['cancelled', 'noShow'];

function plain(record: any) {
  return record?.get ? record.get({ plain: true }) : record;
}

function normalizeServiceIds(value: unknown): Array<number | string> {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new AvailabilityError('Selected services must be a list of IDs.');
  const ids = new Map<string, number | string>();
  for (const item of value) {
    const id = item && typeof item === 'object' ? (item as { id?: unknown }).id : item;
    if (id == null || id === '') continue;
    const key = String(id);
    if (!/^\d+$/.test(key)) throw new AvailabilityError('Selected services contain an invalid ID.');
    ids.set(key, id as number | string);
  }
  return [...ids.values()];
}

function dateParts(value: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(value).reduce<Record<string, string>>((result, part) => {
    result[part.type] = part.value;
    return result;
  }, {});
  return parts;
}

export function localDate(value: Date, timeZone: string) {
  const parts = dateParts(value, timeZone);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function weekday(date: string, timeZone: string) {
  const name = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(new Date(`${date}T12:00:00Z`));
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(name);
}

// Convert a business-local date/time into an instant. The second pass handles daylight-saving offsets.
export function atBusinessTime(date: string, time: string, timeZone: string) {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const utc = Date.UTC(year, month - 1, day, hour, minute || 0);
  const offsetAt = (instant: number) => {
    const p = dateParts(new Date(instant), timeZone);
    return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second || 0)) - instant;
  };
  let instant = utc - offsetAt(utc);
  instant = utc - offsetAt(instant);
  return new Date(instant);
}

function asPeriods(value: unknown): Period[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item: any) => item && /^\d{2}:\d{2}$/.test(item.start) && /^\d{2}:\d{2}$/.test(item.end) && item.start < item.end);
}

export function addDays(date: string, days: number) {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function dateOnlyValue(value: unknown) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return typeof value === 'string' ? value.slice(0, 10) : '';
}

const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_NAMES: Record<string, string> = { sun: 'Sundays', mon: 'Mondays', tue: 'Tuesdays', wed: 'Wednesdays', thu: 'Thursdays', fri: 'Fridays', sat: 'Saturdays' };

/**
 * Why a service cannot be booked on a business date (YYYY-MM-DD, salon time zone), or null. Services may limit the
 * days they can be booked (e.g. a Sunday-only promotion: availableDays = ['sun']) and may have an optional date
 * window (availableFrom / availableUntil, inclusive). Empty values mean no restriction.
 */
export function serviceBookingBlock(service: { name?: string | null; availableDays?: unknown; availableFrom?: unknown; availableUntil?: unknown }, date: string): string | null {
  const name = service.name || 'This service';
  const days = Array.isArray(service.availableDays) ? service.availableDays.map(String) : [];
  const day = DAY_KEYS[new Date(`${date}T12:00:00Z`).getUTCDay()];
  if (days.length && !days.includes(day)) return `${name} can only be booked on ${days.map((d) => DAY_NAMES[d] || d).join(', ')}.`;
  const from = service.availableFrom ? String(service.availableFrom).slice(0, 10) : null;
  const until = service.availableUntil ? String(service.availableUntil).slice(0, 10) : null;
  if (from && date < from) return `${name} is available from ${from}.`;
  if (until && date > until) return `${name} was available until ${until}.`;
  return null;
}

export class AvailabilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AvailabilityError';
  }
}

export class AvailabilityService {
  constructor(private db: any, private transaction?: any) {}

  async lockStaff(staffIds: Array<number | string | null | undefined>) {
    if (!this.transaction) return; // Read-only availability checks do not acquire write locks.
    const ids = [...new Set(staffIds.filter((id) => id != null).map(String))];
    if (!ids.length) return;
    // All scheduling mutations lock the same staff rows in the same order. A second
    // booking/leave/shift change then validates after the first transaction commits.
    await this.db.getModel('staff').findAll({
      where: { id: ids }, attributes: ['id'], order: [['id', 'ASC']],
      transaction: this.transaction, lock: this.transaction.LOCK?.UPDATE || 'UPDATE',
    });
  }

  private repository(name: string) {
    const repo = this.db.getRepository(name);
    return {
      find: (options: any = {}) => repo.find({ ...options, transaction: this.transaction }),
      findOne: (options: any = {}) => repo.findOne({ ...options, transaction: this.transaction }),
      update: (options: any) => repo.update({ ...options, transaction: this.transaction }),
      destroy: (options: any) => repo.destroy({ ...options, transaction: this.transaction }),
      createMany: (options: any) => repo.createMany({ ...options, transaction: this.transaction }),
    };
  }

  async settings(): Promise<AvailabilitySettings> {
    const record = await this.repository('appointmentAvailabilitySettings').findOne({});
    return { ...DEFAULT_SETTINGS, ...(plain(record) || {}) };
  }

  async shiftLeaveConflict(shift: any): Promise<ShiftLeaveConflict | null> {
    if (!shift.staffId || ['cancelled', 'onLeave'].includes(shift.status)) return null;
    const start = new Date(shift.startTime);
    const end = new Date(shift.endTime);
    // Leave ordinary form validation to the existing shift workflow.
    if (!Number.isFinite(+start) || !Number.isFinite(+end) || end <= start) return null;
    const records = await this.repository('staffAvailabilityLeaves').find({
      filter: { staffId: shift.staffId, startTime: { $lt: end }, endTime: { $gt: start } },
      sort: ['startTime', 'id'],
    });
    if (!records.length) return null;
    const leave = plain(records[0]);
    const [settings, member] = await Promise.all([
      this.settings(),
      this.repository('staff').findOne({ filter: { id: shift.staffId }, fields: ['firstName', 'lastName'] }),
    ]);
    const staff = plain(member);
    const name = [staff?.firstName, staff?.lastName].filter(Boolean).join(' ').trim() || 'This staff member';
    const from = new Date(leave.startTime);
    const to = new Date(leave.endTime);
    const fromParts = dateParts(from, settings.timeZone);
    const toParts = dateParts(to, settings.timeZone);
    const allDay = [fromParts, toParts].every((p) => p.hour === '00' && p.minute === '00' && p.second === '00');
    const format = new Intl.DateTimeFormat('en-US', {
      timeZone: settings.timeZone, month: 'short', day: 'numeric', year: 'numeric',
      ...(!allDay ? { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' as const } : {}),
    });
    // All-day leave has an exclusive midnight end: Oct 23 -> Oct 24 means Oct 23 only.
    const last = allDay ? new Date(+to - 1) : to;
    const period = allDay && localDate(from, settings.timeZone) === localDate(last, settings.timeZone)
      ? `on ${format.format(from)}`
      : `from ${format.format(from)} to ${format.format(last)}`;
    return {
      leaveIds: records.map((row: any) => plain(row).id),
      staffName: name,
      period,
      message: `${name} is recorded as on leave ${period}. Create this shift anyway to override the leave only for these hours.`,
    };
  }

  async assertShiftOutsideLeave(shift: any) {
    const conflict = await this.shiftLeaveConflict(shift);
    if (conflict) throw new AvailabilityError(conflict.message);
  }

  private async snapshot(start: Date, end: Date, staffId?: number | string, configuration?: AvailabilitySettings): Promise<Snapshot> {
    const settings = configuration || await this.settings();
    const first = localDate(start, settings.timeZone);
    const last = localDate(new Date(end.getTime() - 1), settings.timeZone);
    const from = atBusinessTime(first, '00:00', settings.timeZone);
    const to = atBusinessTime(addDays(last, 1), '00:00', settings.timeZone);
    const owner = staffId ? [{ staffId }] : [];
    const overlap = [{ startTime: { $lt: to } }, { endTime: { $gt: from } }];
    const [staff, shifts, overrides, leaves, appointments] = await Promise.all([
      this.repository('staff').find({ ...(staffId ? { filter: { id: staffId } } : {}), fields: ['id', 'firstName', 'lastName', 'active'] }),
      this.repository('employeeShifts').find({ filter: { $and: [...owner, ...overlap] } }),
      this.repository('staffAvailabilityOverrides').find({ filter: { $and: [...owner, { date: { $gte: first } }, { date: { $lte: last } }] }, sort: ['-updatedAt', '-id'] }),
      this.repository('staffAvailabilityLeaves').find({ filter: { $and: [...owner, ...overlap] } }),
      this.repository('appointments').find({ filter: { $and: [...owner, { status: { $notIn: UNAVAILABLE_STATUSES } }, { startTime: { $lt: to } }, { $or: [{ endTime: { $gt: from } }, { endTime: null }] }] }, fields: ['id', 'staffId', 'startTime', 'endTime', 'status'] }),
    ]);
    return { settings, staff: staff.map(plain), shifts: shifts.map(plain), overrides: overrides.map(plain), leaves: leaves.map(plain), appointments: appointments.map(plain) };
  }

  private ranges(snapshot: Snapshot, staffId: number | string, start: Date, end: Date): Range[] {
    const sameStaff = (row: any) => String(row.staffId) === String(staffId);
    const ranges: Range[] = [];
    const timeZone = snapshot.settings.timeZone;
    for (let date = localDate(start, timeZone); date <= localDate(new Date(end.getTime() - 1), timeZone); date = addDays(date, 1)) {
      const dayStart = atBusinessTime(date, '00:00', timeZone);
      const dayEnd = atBusinessTime(addDays(date, 1), '00:00', timeZone);
      const override = snapshot.overrides.find((row) => sameStaff(row) && dateOnlyValue(row.date) === date);
      if (override) {
        if (override.isWorking) for (const period of asPeriods(override.periods)) ranges.push({ start: atBusinessTime(date, period.start, timeZone), end: atBusinessTime(date, period.end, timeZone) });
      } else {
        for (const shift of snapshot.shifts.filter((row) => {
          if (!sameStaff(row) || row.status === 'cancelled') return false;
          if (row.status !== 'onLeave') return true;
          // A projected partial leave marks the whole calendar tile as onLeave.
          // Keep its base hours and let the exact leave interval below exclude only time away.
          const notes = String(row.notes || '');
          return notes.includes('[Availability schedule ') && snapshot.leaves.some((leave) => sameStaff(leave) && notes.includes(`[Availability leave ${leave.id}]`));
        })) {
          const from = new Date(Math.max(new Date(shift.startTime).getTime(), dayStart.getTime()));
          const to = new Date(Math.min(new Date(shift.endTime).getTime(), dayEnd.getTime()));
          if (from < to) ranges.push({ start: from, end: to });
        }
      }
    }
    const merged: Range[] = [];
    for (const range of ranges.sort((a, b) => +a.start - +b.start)) {
      const previous = merged[merged.length - 1];
      if (previous && range.start <= previous.end) previous.end = new Date(Math.max(+previous.end, +range.end));
      else merged.push({ ...range });
    }
    return merged;
  }

  private unavailableReason(snapshot: Snapshot, staffId: number | string, start: Date, end: Date, excludeAppointmentId?: number | string) {
    const sameStaff = (row: any) => String(row.staffId) === String(staffId);
    const staff = snapshot.staff.find((row) => String(row.id) === String(staffId));
    if (!staff || !['active', true].includes(staff.active)) return 'This staff member is inactive or no longer exists.';
    const activeLeave = snapshot.leaves.find((row) => {
      if (!sameStaff(row) || new Date(row.startTime) >= end || new Date(row.endTime) <= start) return false;
      const marker = `[Leave override ${row.id}]`;
      const explicitlyCovered = snapshot.shifts.some((shift) => sameStaff(shift)
        && !['cancelled', 'onLeave'].includes(shift.status)
        && new Date(shift.startTime) <= start
        && new Date(shift.endTime) >= end
        && String(shift.notes || '').includes(marker));
      return !explicitlyCovered;
    });
    if (activeLeave) return 'This time overlaps staff leave.';
    if (!this.ranges(snapshot, staffId, start, end).some((range) => start >= range.start && end <= range.end)) return 'This time is outside the staff member’s available schedule.';
    if (snapshot.appointments.some((row) => sameStaff(row) && String(row.id) !== String(excludeAppointmentId || '') && new Date(row.startTime) < end && new Date(row.endTime || new Date(+new Date(row.startTime) + snapshot.settings.defaultDurationMinutes * 60000)) > start)) return 'This staff member already has an appointment at that time.';
    return '';
  }

  /**
   * Staff who are free for the slot and perform every service of the booking: `serviceIds` when given, otherwise
   * the services already on the appointment being changed (`excludeAppointmentId`), so e.g. the dashboard's
   * "Assign staff" offers only technicians who can do the booked services.
   */
  async availableStaff(input: { startTime: string | Date; endTime?: string | Date; excludeAppointmentId?: number | string; serviceIds?: unknown }) {
    const settings = await this.settings();
    const start = new Date(input.startTime);
    const end = input.endTime ? new Date(input.endTime) : new Date(+start + settings.defaultDurationMinutes * 60000);
    if (!Number.isFinite(+start) || !Number.isFinite(+end) || end <= start) throw new AvailabilityError('Choose a valid appointment start and end time.');
    const snapshot = await this.snapshot(start, end, undefined, settings);
    const serviceIds = input.serviceIds != null
      ? normalizeServiceIds(input.serviceIds)
      : input.excludeAppointmentId != null ? await this.appointmentServiceIds(input.excludeAppointmentId) : [];
    let qualified: Set<string> | null = null;
    if (serviceIds.length) {
      const links = await this.db.getRepository('staffServices').find({ filter: { serviceId: { $in: serviceIds } }, fields: ['staffId', 'serviceId'] });
      const byStaff = new Map<string, Set<string>>();
      for (const link of links) {
        const row = plain(link);
        const set = byStaff.get(String(row.staffId)) || new Set<string>();
        set.add(String(row.serviceId));
        byStaff.set(String(row.staffId), set);
      }
      qualified = new Set([...byStaff.entries()].filter(([, set]) => serviceIds.every((id) => set.has(String(id)))).map(([staffId]) => staffId));
    }
    return {
      staff: snapshot.staff
        .filter((row) => !qualified || qualified.has(String(row.id)))
        .filter((row) => !this.unavailableReason(snapshot, row.id, start, end, input.excludeAppointmentId))
        .map((row) => ({ id: row.id, firstName: row.firstName, lastName: row.lastName })),
    };
  }

  async assertShiftChange(shift: any, previous: any, deleting = false, removedIds: Array<number | string> = []) {
    if (!previous?.staffId) return;
    const start = new Date(previous.startTime);
    const end = new Date(previous.endTime);
    if (!Number.isFinite(+start) || !Number.isFinite(+end) || end <= start) return;
    const snapshot = await this.snapshot(start, end, previous.staffId);
    const affected = snapshot.appointments.filter((row) => ['scheduled', 'confirmed', 'inProgress'].includes(row.status) && new Date(row.startTime) < end && new Date(row.endTime || +new Date(row.startTime) + 3600000) > start);
    const excluded = new Set([previous.id, ...removedIds].map(String));
    snapshot.shifts = snapshot.shifts.filter((row) => !excluded.has(String(row.id)));
    if (!deleting) snapshot.shifts.push(shift);
    for (const appointment of affected) {
      const from = new Date(appointment.startTime);
      const to = new Date(appointment.endTime || +from + snapshot.settings.defaultDurationMinutes * 60000);
      if (this.unavailableReason(snapshot, previous.staffId, from, to, appointment.id)) throw new AvailabilityError('This shift change would leave an appointment without available staff. Reassign or unassign the appointment first, then update the shift.');
    }
  }

  async assertOverrideChange(override: any, previous?: any, deleting = false, removedIds: Array<number | string> = []) {
    const targets = [previous, override].filter((row) => row?.staffId && row?.date);
    for (const target of targets) {
      const settings = await this.settings();
      const date = dateOnlyValue(target.date);
      const start = atBusinessTime(date, '00:00', settings.timeZone);
      const end = atBusinessTime(addDays(date, 1), '00:00', settings.timeZone);
      const snapshot = await this.snapshot(start, end, target.staffId);
      const excluded = new Set([previous?.id || override?.id || '', ...removedIds].map(String));
      snapshot.overrides = snapshot.overrides.filter((row) => !excluded.has(String(row.id)));
      if (!deleting && override) snapshot.overrides.unshift(override);
      for (const appointment of snapshot.appointments.filter((row) => ['scheduled', 'confirmed', 'inProgress'].includes(row.status))) {
        const from = new Date(appointment.startTime);
        const to = new Date(appointment.endTime || +from + settings.defaultDurationMinutes * 60000);
        if (this.unavailableReason(snapshot, target.staffId, from, to, appointment.id)) throw new AvailabilityError('This availability change conflicts with an appointment. Reassign or unassign it first.');
      }
    }
  }

  async assertStaffChange(staff: any) {
    if (['active', true].includes(staff.active)) return;
    const settings = await this.settings();
    const appointments = await this.repository('appointments').find({ filter: { $and: [
      { staffId: staff.id }, { status: { $in: ['scheduled', 'confirmed', 'inProgress'] } },
      { $or: [{ endTime: { $gt: new Date() } }, { status: 'inProgress' }, { endTime: null, startTime: { $gte: new Date(Date.now() - settings.defaultDurationMinutes * 60000) } }] },
    ] }, fields: ['id'], limit: 1 });
    if (appointments.length) throw new AvailabilityError('This staff member has upcoming appointments. Reassign or unassign them before marking staff inactive.');
  }

  async getWorkingPeriods(staffId: number | string, date: string): Promise<{ periods: Period[]; source: 'leave' | 'shift' | 'none'; settings: AvailabilitySettings }> {
    const settings = await this.settings();
    const dayStart = atBusinessTime(date, '00:00', settings.timeZone);
    const dayEnd = atBusinessTime(addDays(date, 1), '00:00', settings.timeZone);
    const snapshot = await this.snapshot(dayStart, dayEnd, staffId);
    const ranges = this.ranges(snapshot, staffId, dayStart, dayEnd);
    if (!ranges.length) return { periods: [], source: snapshot.leaves.length ? 'leave' : 'none', settings };
    const clock = (value: Date | string) => {
      const parts = dateParts(new Date(value), settings.timeZone);
      return `${parts.hour}:${parts.minute}`;
    };
    return {
      periods: ranges.map((range) => ({ start: clock(range.start), end: clock(range.end) })),
      source: 'shift',
      settings,
    };
  }

  async hasLeaveConflict(staffId: number | string, start: Date, end: Date) {
    const leaves = await this.repository('staffAvailabilityLeaves').find({
      filter: { $and: [{ staffId }, { startTime: { $lt: end } }, { endTime: { $gt: start } }] },
      fields: ['id'], limit: 1,
    });
    return leaves.length > 0;
  }

  async assertStaffProvidesServices(staffId: number | string, serviceIds: unknown, transaction?: any) {
    const requestedIds = normalizeServiceIds(serviceIds);
    if (!requestedIds.length) return;
    const links = await this.db.getRepository('staffServices').find({
      filter: { $and: [{ staffId }, { serviceId: { $in: requestedIds } }] },
      fields: ['serviceId'],
      ...(transaction ? { transaction } : {}),
    });
    const providedIds = new Set(links.map((record: any) => String(plain(record).serviceId)));
    const missingIds = requestedIds.filter((id) => !providedIds.has(String(id)));
    if (missingIds.length) {
      throw new AvailabilityError('The selected staff member does not provide every selected service.');
    }
  }

  async appointmentServiceIds(appointmentId: number | string, transaction?: any) {
    const records = await this.db.getRepository('appointmentServices').find({
      filter: { appointmentId },
      fields: ['serviceId'],
      ...(transaction ? { transaction } : {}),
    });
    const ids = new Map<string, number | string>();
    for (const record of records) {
      const serviceId = plain(record).serviceId;
      if (serviceId != null) ids.set(String(serviceId), serviceId);
    }
    return [...ids.values()];
  }

  async businessDayRange(date: string) {
    const settings = await this.settings();
    return {
      start: atBusinessTime(date, '00:00', settings.timeZone),
      end: atBusinessTime(date, '23:59', settings.timeZone),
    };
  }

  /** Service-specific booking days and optional promotion dates (checked on the salon's calendar date). */
  async assertServicesBookable(serviceIds: unknown, startTime: Date | string, transaction?: any) {
    const ids = normalizeServiceIds(serviceIds);
    if (!ids.length) return;
    const collection = this.db.getCollection?.('services');
    if (collection && !collection.getField?.('availableDays') && !collection.getField?.('availableFrom')) return;
    const start = new Date(startTime);
    if (Number.isNaN(start.getTime())) return;
    const settings = await this.settings();
    const date = localDate(start, settings.timeZone);
    const records = await this.db.getRepository('services').find({
      filter: { id: { $in: ids } },
      fields: ['id', 'name', 'availableDays', 'availableFrom', 'availableUntil'],
      ...(transaction ? { transaction } : {}),
    });
    for (const record of records) {
      const reason = serviceBookingBlock(plain(record), date);
      if (reason) throw new AvailabilityError(reason);
    }
  }

  async assertAvailable(input: { staffId?: number | string; startTime: Date | string; endTime?: Date | string; durationMinutes?: number; excludeAppointmentId?: number | string; serviceIds?: unknown; transaction?: any }) {
    await this.assertServicesBookable(input.serviceIds, input.startTime, input.transaction);
    if (!input.staffId) return; // Appointments may be deliberately unassigned.
    await this.assertStaffProvidesServices(input.staffId, input.serviceIds, input.transaction);
    const start = new Date(input.startTime);
    if (Number.isNaN(start.getTime())) throw new AvailabilityError('Choose a valid appointment start time.');
    const settings = await this.settings();
    const end = input.endTime ? new Date(input.endTime) : new Date(start.getTime() + (input.durationMinutes || settings.defaultDurationMinutes) * 60000);
    if (Number.isNaN(end.getTime()) || end <= start) throw new AvailabilityError('Appointment end time must be after the start time.');
    const snapshot = await this.snapshot(start, end, input.staffId, settings);
    const reason = this.unavailableReason(snapshot, input.staffId, start, end, input.excludeAppointmentId);
    if (reason) throw new AvailabilityError(reason);
  }

  // ------------------------------------------------------------------ online booking

  /** Business hours (System settings → bwBusinessHours) and online-booking limits (bwOnlineBooking). */
  async bookingRules(): Promise<BookingRules> {
    const row = await this.repository('systemSettings').findOne({});
    return readBookingRules(plain(row)?.options || {});
  }

  /** Active staff who perform every one of the services (staff ↔ services assignments). */
  async qualifiedStaff(serviceIds: unknown): Promise<Array<{ id: number | string; firstName?: string; lastName?: string }>> {
    const ids = normalizeServiceIds(serviceIds);
    if (!ids.length) return [];
    const links = await this.repository('staffServices').find({ filter: { serviceId: { $in: ids } }, fields: ['staffId', 'serviceId'] });
    const byStaff = new Map<string, Set<string>>();
    for (const link of links.map(plain)) {
      const set = byStaff.get(String(link.staffId)) || new Set<string>();
      set.add(String(link.serviceId));
      byStaff.set(String(link.staffId), set);
    }
    const qualifiedIds = [...byStaff.entries()].filter(([, set]) => ids.every((id) => set.has(String(id)))).map(([id]) => id);
    if (!qualifiedIds.length) return [];
    const staff = await this.repository('staff').find({ filter: { id: { $in: qualifiedIds } }, fields: ['id', 'firstName', 'lastName', 'active'], sort: ['firstName', 'id'] });
    return staff.map(plain).filter((row: any) => ['active', true].includes(row.active)).map((row: any) => ({ id: row.id, firstName: row.firstName, lastName: row.lastName }));
  }

  private bufferBusy(snapshot: Snapshot, staffId: number | string, excludeAppointmentId?: number | string) {
    return snapshot.appointments
      .filter((row) => String(row.staffId) === String(staffId) && String(row.id) !== String(excludeAppointmentId || ''))
      .map((row) => {
        const start = new Date(row.startTime).getTime();
        const end = row.endTime ? new Date(row.endTime).getTime() : start + snapshot.settings.defaultDurationMinutes * 60000;
        return { start, end };
      });
  }

  /**
   * Bookable start times per business date for an appointment of `durationMinutes` with any of `staffIds`.
   * Uses shifts, schedule overrides, leave, existing (non-cancelled, non-no-show) appointments, business hours,
   * service booking days, minimum notice, maximum advance and the buffer (`excludeAppointmentId`: the appointment
   * being rescheduled does not block itself). Returns { 'YYYY-MM-DD': [{ startTime,
   * endTime, staffIds }] }; dates without a slot are omitted.
   */
  async bookingAvailability(input: { serviceIds: unknown; staffIds: Array<number | string>; durationMinutes: number; from: string; to: string; now?: Date; rules?: BookingRules; excludeAppointmentId?: number | string }) {
    const rules = input.rules || await this.bookingRules();
    const now = input.now || new Date();
    const tz = rules.timeZone;
    const today = localDate(now, tz);
    const lastDate = addDays(today, rules.maxAdvanceDays);
    const from = input.from > today ? input.from : today;
    const to = input.to < lastDate ? input.to : lastDate;
    const result: Record<string, Array<{ startTime: string; endTime: string; staffIds: Array<number | string> }>> = {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to || !input.staffIds.length) return result;
    if (!(input.durationMinutes > 0)) throw new AvailabilityError('Choose a valid service duration.');
    const ids = normalizeServiceIds(input.serviceIds);
    const services = ids.length
      ? (await this.repository('services').find({ filter: { id: { $in: ids } }, fields: ['id', 'name', 'availableDays', 'availableFrom', 'availableUntil'] })).map(plain)
      : [];
    const settings = { ...(await this.settings()), timeZone: tz };
    const start = atBusinessTime(from, '00:00', tz);
    const end = atBusinessTime(addDays(to, 1), '00:00', tz);
    const snapshot = await this.snapshot(start, end, undefined, settings);
    const earliest = now.getTime() + rules.minNoticeMinutes * 60000;
    for (let date = from; date <= to; date = addDays(date, 1)) {
      if (services.some((service: any) => serviceBookingBlock(service, date))) continue;
      const dayStart = atBusinessTime(date, '00:00', tz);
      const dayEnd = atBusinessTime(addDays(date, 1), '00:00', tz);
      const open = atBusinessTime(date, rules.open, tz).getTime();
      const close = atBusinessTime(date, rules.close, tz).getTime();
      const byStart = new Map<number, Array<number | string>>();
      for (const staffId of input.staffIds) {
        const ranges = this.ranges(snapshot, staffId, dayStart, dayEnd).map((r) => ({ start: r.start.getTime(), end: r.end.getTime() }));
        const busy = this.bufferBusy(snapshot, staffId, input.excludeAppointmentId);
        for (const startMs of candidateStarts({ open, close, ranges, durationMinutes: input.durationMinutes, intervalMinutes: rules.intervalMinutes, earliest })) {
          const endMs = startMs + input.durationMinutes * 60000;
          if (this.unavailableReason(snapshot, staffId, new Date(startMs), new Date(endMs), input.excludeAppointmentId)) continue;
          if (violatesBuffer(startMs, endMs, busy, rules.bufferMinutes)) continue;
          const list = byStart.get(startMs) || [];
          list.push(staffId);
          byStart.set(startMs, list);
        }
      }
      if (!byStart.size) continue;
      result[date] = [...byStart.entries()].sort((a, b) => a[0] - b[0]).map(([startMs, staffIds]) => ({
        startTime: new Date(startMs).toISOString(),
        endTime: new Date(startMs + input.durationMinutes * 60000).toISOString(),
        staffIds,
      }));
    }
    return result;
  }

  /**
   * Final server-side check of an online booking, run inside the booking transaction after lockStaff():
   * minimum notice, maximum advance, business hours, the start-time grid, the buffer, and everything
   * assertAvailable() checks (service days, technician qualification, shifts, leave, overlaps).
   */
  async assertBookingSlot(input: { staffId: number | string; startTime: Date | string; durationMinutes: number; serviceIds: unknown; excludeAppointmentId?: number | string; now?: Date; rules?: BookingRules }) {
    const rules = input.rules || await this.bookingRules();
    const now = input.now || new Date();
    const start = new Date(input.startTime);
    if (Number.isNaN(start.getTime())) throw new AvailabilityError('Choose a valid appointment start time.');
    if (!(input.durationMinutes > 0)) throw new AvailabilityError('Choose a valid service duration.');
    const end = new Date(start.getTime() + input.durationMinutes * 60000);
    const tz = rules.timeZone;
    const unavailable = 'This time is no longer available. Please choose another time.';
    if (start.getTime() < now.getTime() + rules.minNoticeMinutes * 60000) throw new AvailabilityError(unavailable);
    const date = localDate(start, tz);
    if (date > addDays(localDate(now, tz), rules.maxAdvanceDays)) throw new AvailabilityError('This date is too far ahead to book online.');
    const open = atBusinessTime(date, rules.open, tz).getTime();
    const close = atBusinessTime(date, rules.close, tz).getTime();
    if (start.getTime() < open || end.getTime() > close) throw new AvailabilityError('This time is outside business hours.');
    if ((start.getTime() - open) % (rules.intervalMinutes * 60000) !== 0) throw new AvailabilityError(unavailable);
    await this.assertAvailable({ staffId: input.staffId, startTime: start, endTime: end, serviceIds: input.serviceIds, excludeAppointmentId: input.excludeAppointmentId, transaction: this.transaction });
    if (rules.bufferMinutes > 0) {
      const snapshot = await this.snapshot(new Date(start.getTime() - rules.bufferMinutes * 60000), new Date(end.getTime() + rules.bufferMinutes * 60000), input.staffId);
      if (violatesBuffer(start.getTime(), end.getTime(), this.bufferBusy(snapshot, input.staffId, input.excludeAppointmentId), rules.bufferMinutes)) throw new AvailabilityError(unavailable);
    }
    return { startTime: start, endTime: end, date };
  }

  async slots(input: { staffId: number | string; date: string; durationMinutes?: number; excludeAppointmentId?: number | string }) {
    const settings = await this.settings();
    const duration = input.durationMinutes || settings.defaultDurationMinutes;
    if (!Number.isFinite(duration) || duration <= 0) throw new AvailabilityError('Choose a valid service duration.');
    const start = atBusinessTime(input.date, '00:00', settings.timeZone);
    const endOfDay = atBusinessTime(addDays(input.date, 1), '00:00', settings.timeZone);
    const snapshot = await this.snapshot(start, endOfDay, input.staffId, settings);
    const ranges = this.ranges(snapshot, input.staffId, start, endOfDay);
    const slots: Array<{ startTime: string; endTime: string }> = [];
    const interval = Math.max(1, Number(settings.slotIntervalMinutes) || 15);
    for (const range of ranges) {
      let cursor = range.start;
      while (cursor.getTime() + duration * 60000 <= range.end.getTime()) {
        const end = new Date(cursor.getTime() + duration * 60000);
        if (!this.unavailableReason(snapshot, input.staffId, cursor, end, input.excludeAppointmentId)) {
          slots.push({ startTime: cursor.toISOString(), endTime: end.toISOString() });
        }
        cursor = new Date(cursor.getTime() + interval * 60000);
      }
    }
    const source = ranges.length ? 'shift' : snapshot.leaves.length ? 'leave' : 'none';
    return { date: input.date, timeZone: settings.timeZone, source, slots };
  }

  async projectScheduleToEmployeeShifts(input: unknown) {
    const schedule = plain(input);
    const effectiveFrom = dateOnlyValue(schedule?.effectiveFrom);
    const effectiveTo = dateOnlyValue(schedule?.effectiveTo);
    if (!schedule?.id || !schedule.staffId || !effectiveFrom || !schedule.isWorking) return 0;

    const marker = `[Availability schedule ${schedule.id}]`;
    const shifts = this.repository('employeeShifts');
    const existing = await shifts.find({ filter: { notes: { $includes: marker } }, fields: ['id', 'staffId', 'startTime', 'endTime', 'status', 'calendarTitle'] });
    const staffName = await this.staffDisplayName(schedule.staffId);

    // Older projections used the generic title "Available". Keep existing
    // calendar records readable after upgrades without recreating the shifts.
    for (const record of existing) {
      const shift = plain(record);
      if (shift.status !== 'onLeave' && shift.calendarTitle !== staffName) {
        await shifts.update({ filterByTk: shift.id, values: { calendarTitle: staffName } });
        shift.calendarTitle = staffName;
      }
    }

    const settings = await this.settings();
    const today = localDate(new Date(), settings.timeZone);
    const firstDate = effectiveFrom > today ? effectiveFrom : today;
    const horizon = addDays(today, 89);
    const lastDate = effectiveTo && effectiveTo < horizon ? effectiveTo : horizon;
    if (lastDate < firstDate) return 0;

    const records: Array<Record<string, unknown>> = [];
    const periods = asPeriods(schedule.periods);
    for (let date = firstDate; date <= lastDate; date = addDays(date, 1)) {
      if (weekday(date, settings.timeZone) !== Number(schedule.weekday)) continue;
      for (const period of periods) {
        const startTime = atBusinessTime(date, period.start, settings.timeZone);
        const endTime = atBusinessTime(date, period.end, settings.timeZone);
        records.push({
          staffId: schedule.staffId,
          shiftDate: date,
          startTime,
          endTime,
          shiftType: 'availability',
          status: 'scheduled',
          calendarTitle: staffName,
          notes: `${marker}${schedule.notes ? ` ${schedule.notes}` : ''}`,
        });
      }
    }
    // A manually entered shift for the same hours already shows the staff member as working,
    // so generating another one would just double it on the calendar.
    const manual = (await shifts.find({
      filter: { $and: [{ staffId: schedule.staffId }, { shiftDate: { $gte: firstDate } }, { shiftDate: { $lte: lastDate } }, { shiftType: { $ne: 'availability' } }, { status: { $ne: 'cancelled' } }] },
      fields: ['startTime', 'endTime'],
    })).map((item: any) => plain(item));
    const covered = (record: Record<string, any>) => manual.some((item: any) => new Date(item.startTime) <= new Date(record.startTime as any) && new Date(item.endTime) >= new Date(record.endTime as any));
    // A projection may already exist when a covering manual shift is added later.
    // Cancel that generated row so the staff member appears only once. Cancelled
    // projections remain as history and are ignored if the schedule is projected again.
    for (const item of existing) {
      const projected = plain(item);
      if (projected.status !== 'cancelled' && covered(projected)) {
        await shifts.update({ filterByTk: projected.id, values: { status: 'cancelled' }, hooks: false });
        projected.status = 'cancelled';
      }
    }
    const fresh = records.filter((record) => !covered(record) && !existing.some((item: any) => {
      const current = plain(item);
      return current.status !== 'cancelled'
        && String(current.staffId) === String(record.staffId)
        && +new Date(current.startTime) === +new Date(record.startTime as any)
        && +new Date(current.endTime) === +new Date(record.endTime as any);
    }));
    if (!fresh.length) return 0;
    await shifts.createMany({ records: fresh });
    return fresh.length;
  }

  async clearScheduleProjection(input: unknown) {
    const schedule = plain(input);
    if (!schedule?.id) return;
    const settings = await this.settings();
    const today = localDate(new Date(), settings.timeZone);
    await this.repository('employeeShifts').destroy({ filter: { $and: [{ notes: { $includes: `[Availability schedule ${schedule.id}]` } }, { startTime: { $gte: atBusinessTime(today, '00:00', settings.timeZone) } }] } });
  }

  async reconcileScheduleProjection(input: unknown) {
    const schedule = plain(input);
    if (!schedule?.id) return;
    // Add final coverage first so expanding/changing a schedule does not temporarily
    // strand an appointment while its original generated shifts are removed.
    await this.projectScheduleToEmployeeShifts(schedule);
    await this.applyExistingLeaves(schedule.staffId);
    const settings = await this.settings();
    const today = localDate(new Date(), settings.timeZone);
    const shifts = this.repository('employeeShifts');
    const generated = (await shifts.find({ filter: { notes: { $includes: `[Availability schedule ${schedule.id}]` } } })).map(plain);
    const obsolete = generated.filter((shift: any) => {
      const date = localDate(new Date(shift.startTime), settings.timeZone);
      if (date < today) return false; // Historical shift records are retained.
      return !schedule.isWorking || String(shift.staffId) !== String(schedule.staffId)
        || date < dateOnlyValue(schedule.effectiveFrom) || (!!schedule.effectiveTo && date > dateOnlyValue(schedule.effectiveTo))
        || weekday(date, settings.timeZone) !== Number(schedule.weekday)
        || !asPeriods(schedule.periods).some((period) => +atBusinessTime(date, period.start, settings.timeZone) === +new Date(shift.startTime) && +atBusinessTime(date, period.end, settings.timeZone) === +new Date(shift.endTime));
    });
    if (obsolete.length) await shifts.destroy({ filterByTk: obsolete.map((shift: any) => shift.id) });
  }

  async projectExistingSchedules() {
    const schedules = await this.repository('staffAvailabilitySchedules').find({ filter: { isWorking: true } });
    for (const schedule of schedules) await this.projectScheduleToEmployeeShifts(schedule);
  }

  /**
   * Synchronize saved leave into every overlapping shift. Generated and manual
   * shifts both represent working availability, so leaving manual rows scheduled
   * would incorrectly show an absent staff member on the calendar. A shift that
   * was explicitly confirmed with a matching leave-override marker is preserved.
   */
  async applyLeaveToEmployeeShifts(input: unknown) {
    const leave = plain(input);
    const start = new Date(leave?.startTime);
    const end = new Date(leave?.endTime);
    if (!leave?.id || !leave.staffId || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return 0;

    const marker = `[Availability leave ${leave.id}]`;
    const staffName = await this.staffDisplayName(leave.staffId);
    const calendarTitle = `On leave — ${staffName}`;
    const shifts = this.repository('employeeShifts');
    const overlappingShifts = await shifts.find({
      filter: {
        $and: [
          { staffId: leave.staffId },
          { startTime: { $lt: end } },
          { endTime: { $gt: start } },
        ],
      },
    });

    let updated = 0;
    for (const record of overlappingShifts) {
      const shift = plain(record);
      const notes = typeof shift.notes === 'string' ? shift.notes : '';
      // A manager explicitly scheduled this staff member during this leave.
      // Preserve that exact working window while retaining the leave record.
      if (notes.includes(`[Leave override ${leave.id}]`)) continue;
      if (notes.includes(marker)) {
        if (shift.status === 'onLeave' && shift.calendarTitle === calendarTitle) continue;
        await shifts.update({ filterByTk: shift.id, values: { status: 'onLeave', calendarTitle }, hooks: false });
        updated += 1;
        continue;
      }
      await shifts.update({
        filterByTk: shift.id,
        hooks: false,
        values: {
          status: 'onLeave',
          calendarTitle,
          notes: `${notes}${notes ? ' ' : ''}${marker}`,
        },
      });
      updated += 1;
    }
    return updated;
  }

  async clearLeaveProjection(input: unknown) {
    const leave = plain(input);
    if (!leave?.id) return 0;

    const marker = `[Availability leave ${leave.id}]`;
    const shifts = this.repository('employeeShifts');
    const leaveShifts = await shifts.find({ filter: { notes: { $includes: marker } } });
    let updated = 0;
    for (const record of leaveShifts) {
      const shift = plain(record);
      const notes = typeof shift.notes === 'string' ? shift.notes : '';
      const remainingNotes = notes.replace(marker, '').replace(/\s{2,}/g, ' ').trim();
      const hasAnotherLeave = remainingNotes.includes('[Availability leave ');
      const staffName = hasAnotherLeave ? null : await this.staffDisplayName(shift.staffId);
      await shifts.update({
        filterByTk: shift.id,
        hooks: false,
        values: {
          notes: remainingNotes,
          ...(hasAnotherLeave ? {} : { status: 'scheduled', calendarTitle: staffName }),
        },
      });
      updated += 1;
    }
    return updated;
  }

  async applyExistingLeaves(staffId?: number | string) {
    const leaves = await this.repository('staffAvailabilityLeaves').find({
      ...(staffId ? { filter: { staffId } } : {}),
    });
    for (const leave of leaves) await this.applyLeaveToEmployeeShifts(leave);
  }

  private async staffDisplayName(staffId: number | string) {
    const staff = await this.repository('staff').find({
      filter: { id: staffId },
      fields: ['firstName', 'lastName'],
      limit: 1,
    });
    const record = plain(staff[0]);
    const name = [record?.firstName, record?.lastName]
      .filter((part) => typeof part === 'string' && part.trim())
      .join(' ')
      .trim();
    return name || 'Staff member';
  }

  /**
   * Appointments a leave period would strand, each with the other staff members who could take it.
   * Used by the leave form to ask who should cover before the leave is saved.
   */
  async leaveConflicts(input: { staffId: number | string; startTime: Date | string; endTime: Date | string }) {
    const start = new Date(input.startTime);
    const end = new Date(input.endTime);
    if (!input.staffId || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return [];
    const settings = await this.settings();
    const appointments = await this.repository('appointments').find({
      filter: { $and: [
        { staffId: input.staffId },
        { status: { $in: ['scheduled', 'confirmed', 'inProgress'] } },
        { startTime: { $lt: end } },
        { $or: [{ endTime: { $gt: start } }, { endTime: null }] },
      ] },
      appends: ['customer'],
      sort: ['startTime'],
    });
    const result = [];
    for (const record of appointments) {
      const appointment = plain(record);
      const appointmentEnd = appointment.endTime || new Date(+new Date(appointment.startTime) + settings.defaultDurationMinutes * 60000).toISOString();
      if (new Date(appointmentEnd) <= start) continue;
      const available = await this.availableStaff({ startTime: appointment.startTime, endTime: appointmentEnd, excludeAppointmentId: appointment.id });
      const candidates = available.staff.filter((staff) => String(staff.id) !== String(input.staffId)).map((staff) => ({ id: staff.id, name: [staff.firstName, staff.lastName].filter(Boolean).join(' ') || 'Staff member' }));
      const customer = plain(appointment.customer);
      result.push({
        id: appointment.id,
        startTime: appointment.startTime,
        endTime: appointmentEnd,
        status: appointment.status,
        customerName: [customer?.firstName, customer?.lastName].filter(Boolean).join(' ') || 'Customer',
        candidates,
      });
    }
    return result;
  }

  async assertNoAppointmentsWouldBeInvalidated(staffId: number | string, start: Date, end: Date) {
    const settings = await this.settings();
    const appointments = await this.repository('appointments').find({
      filter: { $and: [{ staffId }, { status: { $in: ['scheduled', 'confirmed', 'inProgress'] } }, { startTime: { $lt: end } }, { $or: [{ endTime: { $gt: start } }, { endTime: null }] }] },
      fields: ['id', 'startTime', 'endTime'],
    });
    if (appointments.some((record: any) => {
      const appointment = plain(record);
      return new Date(appointment.endTime || +new Date(appointment.startTime) + settings.defaultDurationMinutes * 60000) > start;
    })) {
      throw new AvailabilityError('This change conflicts with an existing appointment. Reschedule the appointment first.');
    }
  }
}
