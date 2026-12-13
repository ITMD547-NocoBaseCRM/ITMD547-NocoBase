// Public online booking: pure helpers (only node:crypto). Unit-tested in __tests__/core.test.ts.

import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual, createCipheriv, createDecipheriv } from 'node:crypto';

// ------------------------------------------------------------------ tokens, codes, references

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** 256-bit random token, base64url (43 characters). Only its hash is stored. */
export function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

export function isWellFormedToken(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_PATTERN.test(token);
}

/** HMAC-SHA256 with the app's APP_KEY when available (a database copy alone cannot check guesses offline). */
/** Short-lived encryption of a management token until the confirmation email is sent (AES-256-GCM, key from APP_KEY). */
export function sealSecret(value: string, secret?: string): string {
  const key = createHash('sha256').update(`seal:${secret || 'dev'}`, 'utf8').digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
}

export function openSecret(sealed: unknown, secret?: string): string | null {
  try {
    const [iv, tag, data] = String(sealed || '').split('.').map((p) => Buffer.from(p, 'base64url'));
    const key = createHash('sha256').update(`seal:${secret || 'dev'}`, 'utf8').digest();
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** Exact cents for booking prices (numbers with at most 2 decimals). null when a payable line has no price. */
export function totalCents(lines: Array<{ price: number | null; included?: boolean }>): number | null {
  let total = 0;
  for (const line of lines) {
    if (line.included) continue;
    if (typeof line.price !== 'number' || !Number.isFinite(line.price)) return null;
    total += Math.round(Number(line.price.toFixed(2)) * 100);
  }
  return total;
}

export function hashSecret(value: string, secret?: string): string {
  if (secret) return createHmac('sha256', secret).update(value, 'utf8').digest('hex');
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function sameHash(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** Six-digit one-time code for returning-customer verification. */
export function generateCode(): string {
  return String(randomInt(0, 1000000)).padStart(6, '0');
}

// Crockford-style alphabet without 0/O/1/I/L/U: easy to read out over the phone.
const REF_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Booking reference shown to the customer, e.g. "BW-7KQ4MZ". Not an internal id; random, not sequential. */
export function generateReference(): string {
  let out = '';
  for (let i = 0; i < 6; i += 1) out += REF_ALPHABET[randomInt(0, REF_ALPHABET.length)];
  return `BW-${out}`;
}

export function isValidIdempotencyKey(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9-]{16,64}$/.test(value);
}

// ------------------------------------------------------------------ contact details

/** Same normalisation as the "Customers: normalize email" workflow: trimmed, lower-case, empty → null. */
export function normalizeEmail(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const email = String(value).trim().toLowerCase();
  return email || null;
}

export function isValidEmail(email: string | null): boolean {
  return !!email && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function phoneDigits(value: unknown): string {
  return String(value ?? '').replace(/\D/g, '');
}

/**
 * Phones are stored as typed (the CRM converts to E.164 only when an SMS is queued), trimmed and with repeated
 * spaces collapsed. A US number needs 10 digits (or 11 starting with 1); other numbers 8–15 digits with a leading +.
 */
export function normalizePhone(value: unknown): { ok: true; value: string } | { ok: false } {
  const raw = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!raw || raw.length > 32 || !/^[+\d\s().-]+$/.test(raw)) return { ok: false };
  const digits = phoneDigits(raw);
  const us = digits.length === 10 || (digits.length === 11 && digits.startsWith('1'));
  const intl = raw.startsWith('+') && digits.length >= 8 && digits.length <= 15;
  return us || intl ? { ok: true, value: raw } : { ok: false };
}

/** Comparable key for duplicate detection: the last 10 digits (US numbers with or without the leading 1). */
export function phoneKey(value: unknown): string {
  const digits = phoneDigits(value);
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

// ------------------------------------------------------------------ dates

export function isoDate(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? value : null;
}

/** MMDD birthday key, as the CRM derives it (customers.beforeSave): January 5 → 105, December 25 → 1225. */
export function birthMonthDay(dateOfBirth: string | null): number | null {
  const match = typeof dateOfBirth === 'string' ? dateOfBirth.match(/^\d{4}-(\d{2})-(\d{2})/) : null;
  return match ? Number(match[1] + match[2]) : null;
}

// ------------------------------------------------------------------ customer form

export type Enums = { referralSource: string[]; skinProfile: string[]; skinSensitivities: string[] };

export const CONSENT_KEYS = ['emailTransactionalOptIn', 'smsTransactionalOptIn', 'emailMarketingOptIn', 'smsMarketingOptIn'] as const;
export type ConsentKey = (typeof CONSENT_KEYS)[number];
export const CONSENT_MAP: Record<ConsentKey, { channel: 'email' | 'sms'; purpose: 'transactional' | 'marketing' }> = {
  emailTransactionalOptIn: { channel: 'email', purpose: 'transactional' },
  smsTransactionalOptIn: { channel: 'sms', purpose: 'transactional' },
  emailMarketingOptIn: { channel: 'email', purpose: 'marketing' },
  smsMarketingOptIn: { channel: 'sms', purpose: 'marketing' },
};

/** Customer fields the public form may write. Everything else (status, statistics, notes, ids) is never read. */
export const PROFILE_FIELDS = ['firstName', 'lastName', 'email', 'phone', 'address', 'dateOfBirth', 'referralSource', 'skinProfile', 'skinProfileOther', 'skinSensitivities', 'skinSensitivitiesOther'] as const;
export type ProfileField = (typeof PROFILE_FIELDS)[number];
export type ProfileValues = Partial<Record<ProfileField, any>>;

const TEXT_LIMITS: Partial<Record<ProfileField, number>> = { firstName: 80, lastName: 80, address: 300, skinProfileOther: 300, skinSensitivitiesOther: 300 };
const OPTIONAL_CLEARABLE: ProfileField[] = ['address', 'dateOfBirth', 'referralSource', 'skinProfile', 'skinProfileOther', 'skinSensitivities', 'skinSensitivitiesOther'];

export type ParsedCustomer = {
  values: ProfileValues; // only fields that were sent; null / [] = intentionally cleared
  consents: Partial<Record<ConsentKey, boolean>>; // only controls that were sent
  errors: Record<string, string>;
};

const has = (o: any, k: string) => o != null && Object.prototype.hasOwnProperty.call(o, k);

function cleanText(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  return text ? text.slice(0, max) : null;
}

/**
 * Validates the public customer form. A key that is absent means "not provided" (an existing value is kept);
 * null, '' or [] for an optional field means "cleared". Required: first and last name, email, phone.
 * `today` is the business-local date (YYYY-MM-DD) used to refuse future dates of birth.
 */
export function parseCustomerInput(raw: any, enums: Enums, today: string): ParsedCustomer {
  const input = raw && typeof raw === 'object' ? raw : {};
  const values: ProfileValues = {};
  const errors: Record<string, string> = {};

  for (const key of ['firstName', 'lastName'] as const) {
    const text = cleanText(input[key], TEXT_LIMITS[key] as number);
    if (!text) errors[key] = key === 'firstName' ? 'Enter your first name.' : 'Enter your last name.';
    else values[key] = text;
  }
  const email = normalizeEmail(input.email);
  if (!isValidEmail(email)) errors.email = 'Enter a valid email address, for example name@example.com.';
  else values.email = email;
  const phone = normalizePhone(input.phone);
  if (!phone.ok) errors.phone = 'Enter a valid phone number, for example (312) 555-0123.';
  else values.phone = phone.value;

  for (const key of OPTIONAL_CLEARABLE) {
    if (!has(input, key)) continue;
    const value = input[key];
    const empty = value === null || value === '' || (Array.isArray(value) && value.length === 0);
    if (empty) {
      values[key] = key === 'skinSensitivities' ? [] : null;
      continue;
    }
    if (key === 'address' || key === 'skinProfileOther' || key === 'skinSensitivitiesOther') {
      values[key] = cleanText(value, TEXT_LIMITS[key] as number);
    } else if (key === 'dateOfBirth') {
      const date = isoDate(value);
      if (!date) errors.dateOfBirth = 'Enter a valid date of birth.';
      else if (date > today) errors.dateOfBirth = 'Date of birth cannot be in the future.';
      else if (date < '1900-01-01') errors.dateOfBirth = 'Enter a valid date of birth.';
      else values.dateOfBirth = date;
    } else if (key === 'referralSource' || key === 'skinProfile') {
      if (!enums[key].includes(String(value))) errors[key] = 'Choose one of the listed options.';
      else values[key] = String(value);
    } else if (key === 'skinSensitivities') {
      if (!Array.isArray(value) || value.some((v) => !enums.skinSensitivities.includes(String(v)))) errors.skinSensitivities = 'Choose from the listed sensitivities.';
      else values.skinSensitivities = [...new Set(value.map(String))];
    }
  }
  // "Other" text only makes sense with "Other" selected: the text is cleared when "Other" is not chosen.
  if (has(values, 'skinProfile') && values.skinProfile !== 'other') values.skinProfileOther = null;
  if (has(values, 'skinSensitivities') && !(values.skinSensitivities as string[]).includes('other')) values.skinSensitivitiesOther = null;

  const consents: Partial<Record<ConsentKey, boolean>> = {};
  const rawConsents = input.consents && typeof input.consents === 'object' ? input.consents : {};
  for (const key of CONSENT_KEYS) if (has(rawConsents, key)) consents[key] = rawConsents[key] === true;
  return { values, consents, errors };
}

/**
 * Changes to apply to a verified returning customer: only fields that were provided and differ. The original
 * referral source is never overwritten (it is only filled in when empty).
 */
export function profileUpdates(existing: Record<string, any>, values: ProfileValues): ProfileValues {
  const updates: ProfileValues = {};
  const same = (a: any, b: any) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  for (const key of PROFILE_FIELDS) {
    if (!has(values, key)) continue;
    if (key === 'referralSource' && existing.referralSource) continue;
    let current = existing[key];
    if (key === 'dateOfBirth' && current) current = String(current).slice(0, 10);
    if (key === 'skinSensitivities') current = Array.isArray(current) ? current : [];
    if (!same(current, values[key])) updates[key] = values[key];
  }
  return updates;
}

/** Consent events for the controls whose value differs from the customer's current preference. */
export function consentChanges(current: Record<string, any>, requested: Partial<Record<ConsentKey, boolean>>) {
  const events: Array<{ key: ConsentKey; channel: 'email' | 'sms'; purpose: 'transactional' | 'marketing'; action: 'granted' | 'withdrawn' }> = [];
  for (const key of CONSENT_KEYS) {
    if (!has(requested, key)) continue;
    const want = requested[key] === true;
    if (want === (current[key] === true)) continue;
    events.push({ key, ...CONSENT_MAP[key], action: want ? 'granted' : 'withdrawn' });
  }
  return events;
}

// ------------------------------------------------------------------ catalog

export type CatalogService = { id: any; name?: string; serviceType?: string | null; price?: unknown; packagePrice?: unknown; durationMinutes?: unknown; active?: boolean };

const num = (v: unknown) => (v === null || v === undefined || v === '' ? NaN : Number(v));

/**
 * The price a booking is made at: the regular price, or for a package without one, the package price (the
 * customer books the first session of the package). Null when there is none: never treated as zero.
 */
export function bookingPrice(service: CatalogService): number | null {
  const regular = num(service.price);
  if (Number.isFinite(regular) && regular >= 0) return regular;
  const pkg = num(service.packagePrice);
  if ((service.serviceType || 'service') === 'package' && Number.isFinite(pkg) && pkg >= 0) return pkg;
  return null;
}

/**
 * How a service appears online:
 * - "bookable": active regular services and promotions with a price and duration;
 * - "membership": the membership service, bookable only for a verified customer whose active membership includes it;
 * - "call": shown with "Call to book" (anything without a price or duration; a missing price is never treated
 *   as zero). Packages are bookable at their package price;
 * - "hidden": inactive, or a membership service the customer is not eligible for.
 */
export function onlineAvailability(service: CatalogService, eligibleMembershipServiceIds: Set<string>): 'bookable' | 'membership' | 'call' | 'hidden' {
  if (service.active === false) return 'hidden';
  const type = service.serviceType || 'service';
  const duration = Number(service.durationMinutes);
  const hasDuration = Number.isFinite(duration) && duration > 0;
  if (type === 'membership') return eligibleMembershipServiceIds.has(String(service.id)) && hasDuration ? 'membership' : 'hidden';
  if (bookingPrice(service) === null || !hasDuration) return 'call';
  return 'bookable';
}

/** Public name for a technician: first name and last initial. No contact details, ids of accounts or roles. */
export function technicianName(staff: { firstName?: string | null; lastName?: string | null }): string {
  const first = String(staff.firstName || '').trim();
  const last = String(staff.lastName || '').trim();
  return [first, last ? `${last[0].toUpperCase()}.` : ''].filter(Boolean).join(' ') || 'Technician';
}

/** Estimated total: the sum of known prices. Membership-included services are listed separately, never as $0. */
export function priceSummary(lines: Array<{ price: number | null; included?: boolean }>) {
  let total = 0;
  let included = 0;
  for (const line of lines) {
    if (line.included) included += 1;
    else if (typeof line.price === 'number' && Number.isFinite(line.price)) total += line.price;
  }
  return { total: Math.round(total * 100) / 100, includedCount: included };
}
