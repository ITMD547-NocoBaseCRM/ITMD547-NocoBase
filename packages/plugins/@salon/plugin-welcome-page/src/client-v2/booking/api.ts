/**
 * Calls to the public booking API. Plain fetch, not the NocoBase API client: no staff credentials are attached
 * even when a signed-in staff member opens the page, and a 401 never redirects to the sign-in page.
 */
export type ApiError = { code: string; message: string; fields?: Record<string, string> | null; status: number };

export function createBookingApi(apiBase: string) {
  const base = (apiBase || '/api/').replace(/\/?$/, '/');
  return async function call<T = any>(action: string, body: any = {}, headers: Record<string, string> = {}): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${base}publicBooking:${action}`, {
        method: 'POST',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
    } catch {
      throw { code: 'network', message: 'We could not reach the booking service. Check your connection and try again.', status: 0 } as ApiError;
    }
    const json: any = await response.json().catch(() => null);
    const payload = json && Object.prototype.hasOwnProperty.call(json, 'data') ? json.data : json;
    const error = payload?.error || json?.error || (Array.isArray(json?.errors) ? { code: 'server', message: json.errors[0]?.message } : null);
    if (!response.ok || error) {
      throw { code: error?.code || 'server', message: error?.message || 'Something went wrong. Please try again.', fields: error?.fields || null, status: response.status } as ApiError;
    }
    return payload as T;
  };
}

export const SESSION_HEADER = 'X-Booking-Session';
export const TOKEN_HEADER = 'X-Booking-Token';

export function newIdempotencyKey(): string {
  const c: any = typeof crypto !== 'undefined' ? crypto : null;
  if (c?.randomUUID) return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}

// ------------------------------------------------------------------ formatting (business time zone)

export function fmtTime(iso: string, timeZone: string) {
  return new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
}

export function fmtDateLong(iso: string, timeZone: string) {
  return new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }).format(new Date(iso));
}

export function fmtYmd(ymd: string) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(Date.UTC(y, m - 1, d)));
}

export function zoneLabel(timeZone: string, at = new Date()) {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'long' }).formatToParts(at).find((p) => p.type === 'timeZoneName');
    return part ? `${part.value}` : timeZone;
  } catch {
    return timeZone;
  }
}

export function hourIn(iso: string, timeZone: string) {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hourCycle: 'h23' }).format(new Date(iso)));
}

export function money(n: number | null | undefined) {
  return typeof n === 'number' && Number.isFinite(n) ? `$${n.toFixed(2).replace(/\.00$/, '')}` : '';
}

export function minutes(n: number | null | undefined) {
  if (!n) return '';
  const h = Math.floor(n / 60);
  const m = n % 60;
  return [h ? `${h} hr` : '', m ? `${m} min` : ''].filter(Boolean).join(' ');
}

export function todayIn(timeZone: string) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

export function addDaysYmd(ymd: string, days: number) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ------------------------------------------------------------------ calendar export

export function icsFile(input: { reference: string; title: string; startTime: string; endTime: string; description: string; location?: string }) {
  const stamp = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const esc = (s: string) => s.replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\n/g, '\\n');
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//BeautyWithin//Online booking//EN', 'BEGIN:VEVENT',
    `UID:${input.reference}@beautywithin`, `DTSTAMP:${stamp(new Date().toISOString())}`, `DTSTART:${stamp(input.startTime)}`, `DTEND:${stamp(input.endTime)}`,
    `SUMMARY:${esc(input.title)}`, `DESCRIPTION:${esc(input.description)}`, ...(input.location ? [`LOCATION:${esc(input.location)}`] : []),
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

export function googleCalendarUrl(input: { title: string; startTime: string; endTime: string; description: string; location?: string }) {
  const stamp = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const params = new URLSearchParams({ action: 'TEMPLATE', text: input.title, dates: `${stamp(input.startTime)}/${stamp(input.endTime)}`, details: input.description, location: input.location || '' });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

// ------------------------------------------------------------------ online payment

/** Only Stripe's own hosted checkout pages are followed (no open redirects). */
export function isStripeCheckoutUrl(url: unknown) {
  try {
    const u = new URL(String(url));
    return u.protocol === 'https:' && (u.hostname === 'checkout.stripe.com' || u.hostname.endsWith('.stripe.com'));
  } catch {
    return false;
  }
}

/** sessionStorage key holding the management link while the customer is on Stripe's page (this tab only). */
export const PAY_STORAGE = (ref: string) => `bw-booking-pay:${ref}`;
