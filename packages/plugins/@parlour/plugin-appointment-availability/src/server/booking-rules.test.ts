import { describe, expect, it } from 'vitest';
import { candidateStarts, DEFAULT_BOOKING_RULES, readBookingRules, totalDuration, violatesBuffer } from './booking-rules';

const M = 60000;
const T0 = Date.UTC(2026, 11, 1, 13, 0); // 7:00 AM Chicago (CST) on 2026-12-01

describe('readBookingRules', () => {
  it('uses the configured business hours and online-booking limits', () => {
    const rules = readBookingRules({
      bwBusinessHours: { open: '07:00', close: '19:00', timeZone: 'America/Chicago', appointmentStepMinutes: 15 },
      bwOnlineBooking: { minNoticeMinutes: 120, maxAdvanceDays: 60, bufferMinutes: 0 },
    });
    expect(rules).toEqual(DEFAULT_BOOKING_RULES);
  });
  it('falls back to defaults for missing or invalid values', () => {
    const rules = readBookingRules({ bwBusinessHours: { open: '25:00', close: 'x' }, bwOnlineBooking: { bufferMinutes: -5, maxAdvanceDays: 'abc' } });
    expect(rules.open).toBe('07:00');
    expect(rules.close).toBe('19:00');
    expect(rules.bufferMinutes).toBe(0);
    expect(rules.maxAdvanceDays).toBe(60);
  });
  it('rejects an opening time that is not before the closing time', () => {
    const rules = readBookingRules({ bwBusinessHours: { open: '18:00', close: '09:00' } });
    expect([rules.open, rules.close]).toEqual(['07:00', '19:00']);
  });
});

describe('candidateStarts', () => {
  const day = { open: T0, close: T0 + 12 * 60 * M, intervalMinutes: 15, earliest: 0 };
  it('offers 45-minute appointments only where all 45 minutes fit in the shift', () => {
    const starts = candidateStarts({ ...day, ranges: [{ start: T0 + 2 * 60 * M, end: T0 + 3 * 60 * M }], durationMinutes: 45 });
    // 9:00, 9:15 (ends 10:00). 9:30 would end at 10:15, after the shift.
    expect(starts).toEqual([T0 + 120 * M, T0 + 135 * M]);
  });
  it('clips shifts to business hours', () => {
    const starts = candidateStarts({ ...day, ranges: [{ start: T0 - 120 * M, end: T0 + 30 * M }], durationMinutes: 30 });
    expect(starts).toEqual([T0]);
  });
  it('keeps starts on the grid counted from opening time', () => {
    const starts = candidateStarts({ ...day, ranges: [{ start: T0 + 10 * M, end: T0 + 60 * M }], durationMinutes: 15 });
    expect(starts).toEqual([T0 + 15 * M, T0 + 30 * M, T0 + 45 * M]);
  });
  it('respects the earliest allowed start (minimum notice / past times)', () => {
    const starts = candidateStarts({ ...day, earliest: T0 + 31 * M, ranges: [{ start: T0, end: T0 + 90 * M }], durationMinutes: 30 });
    expect(starts).toEqual([T0 + 45 * M, T0 + 60 * M]);
  });
  it('returns nothing for a non-positive duration', () => {
    expect(candidateStarts({ ...day, ranges: [{ start: T0, end: T0 + 60 * M }], durationMinutes: 0 })).toEqual([]);
  });
});

describe('violatesBuffer', () => {
  const busy = [{ start: T0 + 60 * M, end: T0 + 120 * M }];
  it('is off when the buffer is 0', () => expect(violatesBuffer(T0 + 120 * M, T0 + 150 * M, busy, 0)).toBe(false));
  it('blocks a start inside the buffer after an appointment', () => expect(violatesBuffer(T0 + 125 * M, T0 + 150 * M, busy, 15)).toBe(true));
  it('allows a start exactly one buffer after', () => expect(violatesBuffer(T0 + 135 * M, T0 + 160 * M, busy, 15)).toBe(false));
  it('blocks an end inside the buffer before an appointment', () => expect(violatesBuffer(T0 + 20 * M, T0 + 50 * M, busy, 15)).toBe(true));
});

describe('totalDuration', () => {
  it('adds the service durations (30-minute Brazilian + 15-minute Under Arm = 45)', () => {
    expect(totalDuration([{ durationMinutes: 30 }, { durationMinutes: 15 }])).toBe(45);
  });
  it('is null when a duration is missing', () => expect(totalDuration([{ durationMinutes: 30 }, {}])).toBeNull());
});
