import re, sys
p = sys.argv[1]
s = open(p, encoding='utf-8').read()

def once(old, new):
    global s
    assert s.count(old) == 1, ('anchor', old[:60], s.count(old))
    s = s.replace(old, new, 1)

once("type Period = { start: string; end: string };",
     "import { BookingRules, candidateStarts, readBookingRules, violatesBuffer } from './booking-rules';\n\ntype Period = { start: string; end: string };")
once("function localDate(value: Date, timeZone: string) {", "export function localDate(value: Date, timeZone: string) {")
once("function atBusinessTime(date: string, time: string, timeZone: string) {", "export function atBusinessTime(date: string, time: string, timeZone: string) {")
once("function addDays(date: string, days: number) {", "export function addDays(date: string, days: number) {")

anchor = "  async slots(input: { staffId: number | string; date: string; durationMinutes?: number; excludeAppointmentId?: number | string }) {"
methods = r'''  // ------------------------------------------------------------------ online booking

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
   * service booking days, minimum notice, maximum advance and the buffer. Returns { 'YYYY-MM-DD': [{ startTime,
   * endTime, staffIds }] }; dates without a slot are omitted.
   */
  async bookingAvailability(input: { serviceIds: unknown; staffIds: Array<number | string>; durationMinutes: number; from: string; to: string; now?: Date; rules?: BookingRules }) {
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
        const busy = this.bufferBusy(snapshot, staffId);
        for (const startMs of candidateStarts({ open, close, ranges, durationMinutes: input.durationMinutes, intervalMinutes: rules.intervalMinutes, earliest })) {
          const endMs = startMs + input.durationMinutes * 60000;
          if (this.unavailableReason(snapshot, staffId, new Date(startMs), new Date(endMs))) continue;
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

'''
once(anchor, methods + anchor)
open(p, 'w', encoding='utf-8').write(s)
print('ok')
