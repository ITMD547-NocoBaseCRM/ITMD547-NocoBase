import { isValidEmail, normalizeEmail, phoneDigits, phoneKey } from './core';

/**
 * "Manage My Appointment" lookup from the welcome page: the customer gives the booking reference and the email or
 * phone number used for the booking. Nothing about the booking is ever shown in reply; when both match, a fresh
 * management link is emailed to the address on file. Pure helpers, unit-tested in __tests__/lookup.test.ts.
 */

/** "bw 7kq4mz", "BW-7KQ4MZ", "7KQ4MZ" → "BW-7KQ4MZ"; null when it can't be a reference. */
export function normalizeReference(value: unknown): string | null {
  const s = String(value ?? '').toUpperCase().replace(/[\s_-]/g, '');
  const body = s.startsWith('BW') && s.length === 8 ? s.slice(2) : s;
  return /^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{6}$/.test(body) ? `BW-${body}` : null;
}

export type Contact = { kind: 'email'; value: string } | { kind: 'phone'; value: string };

/** An email address or a phone number (10+ digits), or null. */
export function parseContact(value: unknown): Contact | null {
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > 254) return null;
  if (raw.includes('@')) {
    const email = normalizeEmail(raw);
    return isValidEmail(email) ? { kind: 'email', value: email as string } : null;
  }
  return /^[+\d\s().-]+$/.test(raw) && phoneDigits(raw).length >= 10 ? { kind: 'phone', value: phoneKey(raw) } : null;
}

/** Does the given contact belong to the customer record? (email: exact after normalising; phone: last 10 digits) */
export function contactMatches(contact: Contact, customer: { email?: unknown; phone?: unknown } | null): boolean {
  if (!customer) return false;
  if (contact.kind === 'email') return normalizeEmail(customer.email) === contact.value;
  const key = phoneKey(customer.phone);
  return key.length === 10 && key === contact.value;
}

/** The same reply whatever happened, so the form can't be used to find out which references or contacts exist. */
export const LOOKUP_REPLY = {
  sent: true,
  message: "If those details match a booking, we've emailed a new link to manage it to the email address on that booking. It can take a few minutes to arrive.",
};
