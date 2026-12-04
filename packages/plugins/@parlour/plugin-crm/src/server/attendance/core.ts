// Attendance calculations and helpers. Pure (no database); unit-tested in __tests__/core.test.ts.
//
// All durations are computed from exact timestamps (milliseconds) and rounded to whole minutes only when stored.
// Times are absolute instants, so sessions that cross midnight or a daylight-saving change are measured
// correctly; the business time zone is used only to name the work date and to build period ranges.

export const MINUTE = 60000;

export type AttendanceSettings = {
  lateGraceMinutes: number;
  earlyGraceMinutes: number;
  missedClockInMinutes: number;
  missedClockOutMinutes: number;
  shiftMatchMinutes: number;
  notifyRoutine: boolean;
};

export const DEFAULT_SETTINGS: AttendanceSettings = {
  lateGraceMinutes: 5,
  earlyGraceMinutes: 5,
  missedClockInMinutes: 15,
  missedClockOutMinutes: 60,
  shiftMatchMinutes: 120,
  notifyRoutine: false,
};

const intIn = (v: unknown, min: number, max: number, d: number) => {
  const n = Number(v);
  return v !== null && v !== undefined && v !== '' && Number.isInteger(n) && n >= min && n <= max ? n : d;
};

export function readSettings(row: any): AttendanceSettings {
  const r = row || {};
  return {
    lateGraceMinutes: intIn(r.lateGraceMinutes, 0, 120, DEFAULT_SETTINGS.lateGraceMinutes),
    earlyGraceMinutes: intIn(r.earlyGraceMinutes, 0, 120, DEFAULT_SETTINGS.earlyGraceMinutes),
    missedClockInMinutes: intIn(r.missedClockInMinutes, 1, 24 * 60, DEFAULT_SETTINGS.missedClockInMinutes),
    missedClockOutMinutes: intIn(r.missedClockOutMinutes, 1, 24 * 60, DEFAULT_SETTINGS.missedClockOutMinutes),
    shiftMatchMinutes: intIn(r.shiftMatchMinutes, 0, 12 * 60, DEFAULT_SETTINGS.shiftMatchMinutes),
    notifyRoutine: r.notifyRoutine === true,
  };
}

export const toMinutes = (ms: number) => Math.round(Math.max(0, ms) / MINUTE);
const t = (v: any) => (v instanceof Date ? v.getTime() : v === null || v === undefined ? NaN : new Date(v).getTime());

export type Interval = { start: number; end: number };

/** Merges overlapping intervals so overlapping records are never counted twice. */
export function mergeIntervals(intervals: Interval[]): Interval[] {
  const sorted = intervals.filter((i) => Number.isFinite(i.start) && Number.isFinite(i.end) && i.end > i.start).sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  for (const i of sorted) {
    const last = out[out.length - 1];
    if (last && i.start <= last.end) last.end = Math.max(last.end, i.end);
    else out.push({ ...i });
  }
  return out;
}

/**
 * Gross, break and worked time of one session. An open session or break is measured up to `now`. Breaks are
 * clipped to the session and merged, so overlapping or stray break records can't inflate the break total.
 */
export function sessionMetrics(input: { clockInAt: any; clockOutAt?: any; breaks?: Array<{ startedAt: any; endedAt?: any }>; now?: number }) {
  const now = input.now ?? Date.now();
  const start = t(input.clockInAt);
  const end = Number.isFinite(t(input.clockOutAt)) ? t(input.clockOutAt) : now;
  const grossMs = Math.max(0, end - start);
  const clipped = (input.breaks || []).map((b) => ({
    start: Math.max(start, t(b.startedAt)),
    end: Math.min(end, Number.isFinite(t(b.endedAt)) ? t(b.endedAt) : now),
  }));
  const breakMs = mergeIntervals(clipped).reduce((sum, i) => sum + (i.end - i.start), 0);
  return { grossMs, breakMs, workedMs: Math.max(0, grossMs - breakMs) };
}

/** Late arrival (beyond the grace period) and early arrival, against the scheduled start. */
export function arrival(clockInAt: any, scheduledStartAt: any, graceMinutes: number) {
  const delta = t(clockInAt) - t(scheduledStartAt);
  if (!Number.isFinite(delta)) return { isLate: false, lateMinutes: 0, earlyArrivalMinutes: 0 };
  const isLate = delta > graceMinutes * MINUTE;
  return { isLate, lateMinutes: isLate ? toMinutes(delta) : 0, earlyArrivalMinutes: delta < 0 ? toMinutes(-delta) : 0 };
}

/** Early departure (beyond the grace period), against the scheduled end. */
export function departure(clockOutAt: any, scheduledEndAt: any, graceMinutes: number) {
  const delta = t(scheduledEndAt) - t(clockOutAt);
  if (!Number.isFinite(delta)) return { isEarlyDeparture: false, earlyDepartureMinutes: 0 };
  const isEarly = delta > graceMinutes * MINUTE;
  return { isEarlyDeparture: isEarly, earlyDepartureMinutes: isEarly ? toMinutes(delta) : 0 };
}

/**
 * Extra working time: worked time beyond the scheduled working time (not "overtime" in a payroll sense).
 * Unscheduled attendance has no scheduled time, so all of it is extra.
 */
export function extraMinutes(workedMs: number, scheduledStartAt: any, scheduledEndAt: any) {
  const scheduled = t(scheduledEndAt) - t(scheduledStartAt);
  if (!Number.isFinite(scheduled)) return toMinutes(workedMs);
  return toMinutes(workedMs - scheduled);
}

export type ShiftLike = { id: any; startTime: any; endTime: any; status?: string | null };

/**
 * The shift a clock-in belongs to: a shift (not cancelled / on leave) that has not ended and starts no more than
 * `matchMinutes` from now; the nearest start wins. None → unscheduled attendance.
 */
export function pickShift(shifts: ShiftLike[], now: number, matchMinutes: number): ShiftLike | null {
  const candidates = shifts.filter((s) => !['cancelled', 'onLeave'].includes(String(s.status || '')) && t(s.endTime) > now && t(s.startTime) - matchMinutes * MINUTE <= now);
  candidates.sort((a, b) => Math.abs(t(a.startTime) - now) - Math.abs(t(b.startTime) - now));
  return candidates[0] || null;
}

// ------------------------------------------------------------------ business time zone

function parts(value: Date, timeZone: string) {
  return new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(value).reduce<Record<string, string>>((r, p) => ((r[p.type] = p.value), r), {});
}

export function localDate(value: Date | number, timeZone: string) {
  const p = parts(new Date(value), timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

/** Business-local date + time → instant (two passes handle daylight-saving offsets). */
export function atBusinessTime(date: string, time: string, timeZone: string) {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const utc = Date.UTC(y, m - 1, d, hh, mm || 0);
  const offsetAt = (instant: number) => {
    const p = parts(new Date(instant), timeZone);
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - instant;
  };
  let instant = utc - offsetAt(utc);
  instant = utc - offsetAt(instant);
  return new Date(instant);
}

export function addDays(date: string, days: number) {
  const v = new Date(`${date}T12:00:00Z`);
  v.setUTCDate(v.getUTCDate() + days);
  return v.toISOString().slice(0, 10);
}

/** Inclusive business-date range for the history filters. Weeks start on Monday. */
export function periodDates(period: string, today: string, from?: unknown, to?: unknown): { from: string; to: string } {
  const iso = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  if (period === 'custom' && iso(from) && iso(to) && (from as string) <= (to as string)) return { from: from as string, to: to as string };
  if (period === 'week') {
    const dow = new Date(`${today}T12:00:00Z`).getUTCDay(); // 0 = Sunday
    const start = addDays(today, -((dow + 6) % 7));
    return { from: start, to: addDays(start, 6) };
  }
  if (period === 'month') {
    const [y, m] = today.split('-').map(Number);
    return { from: `${today.slice(0, 7)}-01`, to: new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10) };
  }
  if (period === 'lastMonth') {
    const [y, m] = today.split('-').map(Number);
    const first = new Date(Date.UTC(y, m - 2, 1));
    const last = new Date(Date.UTC(y, m - 1, 0));
    return { from: first.toISOString().slice(0, 10), to: last.toISOString().slice(0, 10) };
  }
  return { from: today, to: today };
}

// ------------------------------------------------------------------ statistics

export type StatSession = { shiftId: any; workedMinutes: number | null; breakMinutes: number | null; isLate: boolean; isEarlyDeparture: boolean; extraMinutes: number | null; clockInAt: any };
export type StatShift = { id: any; startTime: any; endTime: any; status?: string | null };

/**
 * Attendance statistics for one employee over a period.
 * - Scheduled shifts: shifts in the period that have started, excluding cancelled and approved leave.
 * - Attended: scheduled shifts with at least one session (several sessions on one shift count once).
 * - Missed: scheduled shifts that have ended with no session.
 * - Attendance rate = attended ÷ (attended + missed). Punctuality = attended shifts not late ÷ attended.
 * - Late / early departures count once per shift (its first / last session).
 */
export function attendanceStats(shifts: StatShift[], sessions: StatSession[], now: number) {
  const planned = shifts.filter((s) => !['cancelled', 'onLeave'].includes(String(s.status || '')) && t(s.startTime) <= now);
  const byShift = new Map<string, StatSession[]>();
  for (const s of sessions) if (s.shiftId != null) {
    const k = String(s.shiftId);
    byShift.set(k, [...(byShift.get(k) || []), s]);
  }
  const attended = planned.filter((s) => byShift.has(String(s.id)));
  const missed = planned.filter((s) => !byShift.has(String(s.id)) && t(s.endTime) <= now);
  let late = 0;
  let early = 0;
  for (const shift of attended) {
    const list = [...(byShift.get(String(shift.id)) || [])].sort((a, b) => t(a.clockInAt) - t(b.clockInAt));
    if (list[0]?.isLate) late += 1;
    if (list[list.length - 1]?.isEarlyDeparture) early += 1;
  }
  const sum = (k: keyof StatSession) => sessions.reduce((a, s) => a + (Number(s[k]) || 0), 0);
  const scheduledMinutes = planned.reduce((a, s) => a + toMinutes(t(s.endTime) - t(s.startTime)), 0);
  return {
    scheduledShifts: planned.length,
    attendedShifts: attended.length,
    missedShifts: missed.length,
    scheduledMinutes,
    workedMinutes: sum('workedMinutes'),
    breakMinutes: sum('breakMinutes'),
    extraMinutes: sum('extraMinutes'),
    lateArrivals: late,
    earlyDepartures: early,
    unscheduledSessions: sessions.filter((s) => s.shiftId == null).length,
    attendanceRate: attended.length + missed.length ? Math.round((attended.length / (attended.length + missed.length)) * 100) : null,
    punctualityRate: attended.length ? Math.round(((attended.length - late) / attended.length) * 100) : null,
  };
}

// ------------------------------------------------------------------ CSV

export function toCsv(header: string[], rows: Array<Array<unknown>>) {
  const cell = (v: unknown) => {
    let s = v === null || v === undefined ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // no spreadsheet formula injection
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}
