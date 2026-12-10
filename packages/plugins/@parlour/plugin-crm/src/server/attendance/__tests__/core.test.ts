import { describe, expect, it } from 'vitest';
import {
  addDays, arrival, atBusinessTime, attendanceStats, departure, extraMinutes, localDate, mergeIntervals, periodDates,
  pickShift, readSettings, sessionMetrics, toCsv,
} from '../core';

const M = 60000;
const at = (iso: string) => new Date(iso).getTime();
const TZ = 'America/Chicago';

describe('settings', () => {
  it('uses the approved defaults (5 min grace, 15 / 60 min detection) and ignores invalid values', () => {
    expect(readSettings({})).toMatchObject({ lateGraceMinutes: 5, earlyGraceMinutes: 5, missedClockInMinutes: 15, missedClockOutMinutes: 60, notifyRoutine: false });
    expect(readSettings({ lateGraceMinutes: -1, missedClockOutMinutes: 'x' })).toMatchObject({ lateGraceMinutes: 5, missedClockOutMinutes: 60 });
    expect(readSettings({ lateGraceMinutes: 0 }).lateGraceMinutes).toBe(0);
  });
});

describe('sessionMetrics', () => {
  it('worked = gross − breaks', () => {
    const r = sessionMetrics({ clockInAt: '2026-12-01T15:00:00Z', clockOutAt: '2026-12-01T23:00:00Z', breaks: [{ startedAt: '2026-12-01T18:00:00Z', endedAt: '2026-12-01T18:30:00Z' }] });
    expect([r.grossMs / M, r.breakMs / M, r.workedMs / M]).toEqual([480, 30, 450]);
  });
  it('measures open sessions and open breaks up to now', () => {
    const now = at('2026-12-01T17:00:00Z');
    const r = sessionMetrics({ clockInAt: '2026-12-01T15:00:00Z', breaks: [{ startedAt: '2026-12-01T16:45:00Z' }], now });
    expect([r.grossMs / M, r.breakMs / M, r.workedMs / M]).toEqual([120, 15, 105]);
  });
  it('does not double-count overlapping break records and clips breaks to the session', () => {
    const r = sessionMetrics({
      clockInAt: '2026-12-01T15:00:00Z', clockOutAt: '2026-12-01T17:00:00Z',
      breaks: [{ startedAt: '2026-12-01T16:00:00Z', endedAt: '2026-12-01T16:20:00Z' }, { startedAt: '2026-12-01T16:10:00Z', endedAt: '2026-12-01T16:30:00Z' }, { startedAt: '2026-12-01T16:50:00Z', endedAt: '2026-12-01T17:30:00Z' }],
    });
    expect(r.breakMs / M).toBe(40);
  });
  it('handles sessions that cross midnight', () => {
    const r = sessionMetrics({ clockInAt: '2026-12-01T03:00:00Z', clockOutAt: '2026-12-01T09:30:00Z' }); // 9 PM → 3:30 AM Chicago
    expect(r.workedMs / M).toBe(390);
  });
  it('handles the daylight-saving change (2026-11-01, Chicago: 25-hour day)', () => {
    // 11 PM Oct 31 CDT → 7 AM Nov 1 CST is 9 real hours, not 8.
    const start = atBusinessTime('2026-10-31', '23:00', TZ);
    const end = atBusinessTime('2026-11-01', '07:00', TZ);
    expect(sessionMetrics({ clockInAt: start, clockOutAt: end }).workedMs / M).toBe(540);
  });
});

describe('arrival and departure', () => {
  const start = '2026-12-01T15:00:00Z';
  const end = '2026-12-01T23:00:00Z';
  it('is on time within the grace period', () => expect(arrival('2026-12-01T15:05:00Z', start, 5)).toEqual({ isLate: false, lateMinutes: 0, earlyArrivalMinutes: 0 }));
  it('is late beyond the grace period, counted from the scheduled start', () => expect(arrival('2026-12-01T15:12:00Z', start, 5)).toMatchObject({ isLate: true, lateMinutes: 12 }));
  it('records early arrival', () => expect(arrival('2026-12-01T14:40:00Z', start, 5).earlyArrivalMinutes).toBe(20));
  it('early departure beyond grace', () => expect(departure('2026-12-01T22:30:00Z', end, 5)).toEqual({ isEarlyDeparture: true, earlyDepartureMinutes: 30 }));
  it('no early departure within grace', () => expect(departure('2026-12-01T22:57:00Z', end, 5).isEarlyDeparture).toBe(false));
  it('extra time beyond the scheduled time; all of it when unscheduled', () => {
    expect(extraMinutes(510 * M, start, end)).toBe(30);
    expect(extraMinutes(470 * M, start, end)).toBe(0);
    expect(extraMinutes(90 * M, null, null)).toBe(90);
  });
});

describe('pickShift', () => {
  const shifts = [
    { id: 1, startTime: '2026-12-01T15:00:00Z', endTime: '2026-12-01T19:00:00Z' },
    { id: 2, startTime: '2026-12-01T20:00:00Z', endTime: '2026-12-01T23:00:00Z' },
    { id: 3, startTime: '2026-12-01T15:00:00Z', endTime: '2026-12-01T23:00:00Z', status: 'cancelled' },
  ];
  it('matches an early clock-in to the upcoming shift (within the match window)', () => expect(pickShift(shifts, at('2026-12-01T14:00:00Z'), 120)?.id).toBe(1));
  it('supports two shifts a day: picks the nearest start', () => expect(pickShift(shifts, at('2026-12-01T19:30:00Z'), 120)?.id).toBe(2));
  it('ignores cancelled shifts; none → unscheduled', () => expect(pickShift(shifts, at('2026-12-01T10:00:00Z'), 120)).toBeNull());
});

describe('dates', () => {
  it('names the work date in the business time zone', () => expect(localDate(at('2026-12-02T04:30:00Z'), TZ)).toBe('2026-12-01'));
  it('builds period ranges', () => {
    expect(periodDates('week', '2026-11-27')).toEqual({ from: '2026-11-23', to: '2026-11-29' });
    expect(periodDates('month', '2026-11-27')).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(periodDates('lastMonth', '2026-01-15')).toEqual({ from: '2025-12-01', to: '2025-12-31' });
    expect(periodDates('custom', '2026-11-27', '2026-11-01', '2026-11-10')).toEqual({ from: '2026-11-01', to: '2026-11-10' });
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});

describe('attendanceStats', () => {
  const now = at('2026-12-10T00:00:00Z');
  const shifts = [
    { id: 'a', startTime: '2026-12-01T15:00:00Z', endTime: '2026-12-01T23:00:00Z' },
    { id: 'b', startTime: '2026-12-02T15:00:00Z', endTime: '2026-12-02T23:00:00Z' },
    { id: 'c', startTime: '2026-12-03T15:00:00Z', endTime: '2026-12-03T23:00:00Z', status: 'onLeave' },
    { id: 'd', startTime: '2026-12-04T15:00:00Z', endTime: '2026-12-04T23:00:00Z', status: 'cancelled' },
    { id: 'e', startTime: '2026-12-20T15:00:00Z', endTime: '2026-12-20T23:00:00Z' },
  ];
  const sessions = [
    { shiftId: 'a', workedMinutes: 200, breakMinutes: 10, isLate: true, isEarlyDeparture: false, extraMinutes: 0, clockInAt: '2026-12-01T15:20:00Z' },
    { shiftId: 'a', workedMinutes: 240, breakMinutes: 0, isLate: false, isEarlyDeparture: true, extraMinutes: 0, clockInAt: '2026-12-01T19:00:00Z' },
    { shiftId: null, workedMinutes: 60, breakMinutes: 0, isLate: false, isEarlyDeparture: false, extraMinutes: 60, clockInAt: '2026-12-05T15:00:00Z' },
  ];
  it('counts a shift with two sessions once; excludes leave, cancelled and future shifts', () => {
    expect(attendanceStats(shifts, sessions, now)).toMatchObject({
      scheduledShifts: 2, attendedShifts: 1, missedShifts: 1, scheduledMinutes: 960, workedMinutes: 500, breakMinutes: 10,
      extraMinutes: 60, lateArrivals: 1, earlyDepartures: 1, unscheduledSessions: 1, attendanceRate: 50, punctualityRate: 0,
    });
  });
});

describe('merge and CSV', () => {
  it('merges overlapping intervals', () => expect(mergeIntervals([{ start: 0, end: 5 }, { start: 3, end: 8 }, { start: 10, end: 12 }])).toEqual([{ start: 0, end: 8 }, { start: 10, end: 12 }]));
  it('escapes CSV cells and neutralises formulas', () => expect(toCsv(['a', 'b'], [['x,y', '=SUM(1)']])).toBe('a,b\r\n"x,y",\'=SUM(1)\r\n'));
});
