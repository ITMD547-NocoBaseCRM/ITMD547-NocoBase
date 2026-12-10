// Online-booking rules for the availability engine. Pure (no database), unit-tested in booking-rules.test.ts.
//
// Business hours come from System settings → options.bwBusinessHours (the same 7:00 AM – 7:00 PM America/Chicago
// configuration the appointment forms and the "Appointments: business hours" workflow use). The online-booking
// limits come from options.bwOnlineBooking. Missing values fall back to the defaults below.

export type BookingRules = {
  timeZone: string;
  open: string; // HH:mm, business-local
  close: string; // HH:mm, business-local
  intervalMinutes: number; // start-time grid, counted from the opening time
  minNoticeMinutes: number; // earliest bookable start = now + this
  maxAdvanceDays: number; // last bookable business date = today + this
  bufferMinutes: number; // kept free before and after every appointment of the same technician
};

export const DEFAULT_BOOKING_RULES: BookingRules = {
  timeZone: 'America/Chicago',
  open: '07:00',
  close: '19:00',
  intervalMinutes: 15,
  minNoticeMinutes: 120,
  maxAdvanceDays: 60,
  bufferMinutes: 0,
};

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

function intIn(value: unknown, min: number, max: number, fallback: number) {
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

/** Reads the rules from System settings options. Invalid values are ignored (the default is used). */
export function readBookingRules(options: any): BookingRules {
  const hours = (options && options.bwBusinessHours) || {};
  const online = (options && options.bwOnlineBooking) || {};
  const open = HHMM.test(String(hours.open || '')) ? String(hours.open) : DEFAULT_BOOKING_RULES.open;
  const close = HHMM.test(String(hours.close || '')) ? String(hours.close) : DEFAULT_BOOKING_RULES.close;
  const valid = open < close;
  return {
    timeZone: typeof hours.timeZone === 'string' && hours.timeZone ? hours.timeZone : DEFAULT_BOOKING_RULES.timeZone,
    open: valid ? open : DEFAULT_BOOKING_RULES.open,
    close: valid ? close : DEFAULT_BOOKING_RULES.close,
    intervalMinutes: intIn(online.intervalMinutes ?? hours.appointmentStepMinutes, 5, 120, DEFAULT_BOOKING_RULES.intervalMinutes),
    minNoticeMinutes: intIn(online.minNoticeMinutes, 0, 60 * 24 * 30, DEFAULT_BOOKING_RULES.minNoticeMinutes),
    maxAdvanceDays: intIn(online.maxAdvanceDays, 1, 366, DEFAULT_BOOKING_RULES.maxAdvanceDays),
    bufferMinutes: intIn(online.bufferMinutes, 0, 240, DEFAULT_BOOKING_RULES.bufferMinutes),
  };
}

export type Interval = { start: number; end: number }; // epoch milliseconds, end exclusive

/**
 * Start times (epoch ms) on one business day for an appointment of `durationMinutes`, given the technician's
 * working ranges for that day. A start is offered only when the whole appointment fits inside one working range
 * and inside business hours, sits on the interval grid (counted from opening time), and is not before `earliest`.
 */
export function candidateStarts(input: {
  open: number; // business opening instant on that date
  close: number; // business closing instant on that date
  ranges: Interval[]; // technician's working ranges (merged), any order
  durationMinutes: number;
  intervalMinutes: number;
  earliest: number;
}): number[] {
  const duration = input.durationMinutes * 60000;
  const step = input.intervalMinutes * 60000;
  if (!(duration > 0) || !(step > 0)) return [];
  const starts: number[] = [];
  for (const range of input.ranges) {
    const from = Math.max(range.start, input.open, input.earliest);
    const to = Math.min(range.end, input.close);
    if (from >= to) continue;
    let cursor = input.open + Math.ceil((from - input.open) / step) * step;
    while (cursor + duration <= to) {
      starts.push(cursor);
      cursor += step;
    }
  }
  return [...new Set(starts)].sort((a, b) => a - b);
}

/** True when [start, end) comes within `bufferMinutes` of any busy interval. */
export function violatesBuffer(start: number, end: number, busy: Interval[], bufferMinutes: number): boolean {
  if (!(bufferMinutes > 0)) return false;
  const pad = bufferMinutes * 60000;
  return busy.some((b) => b.start < end + pad && b.end > start - pad);
}

/** Sum of service durations, or null when any selected service has no usable duration. */
export function totalDuration(services: Array<{ durationMinutes?: unknown }>): number | null {
  let total = 0;
  for (const s of services) {
    const d = Number(s.durationMinutes);
    if (!Number.isFinite(d) || d <= 0) return null;
    total += d;
  }
  return total > 0 ? total : null;
}
