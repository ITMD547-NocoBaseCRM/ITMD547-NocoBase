// Pure rules for on-site verification (settings, requirements, QR timing, cookies). Unit-tested in __tests__/onsite-core.test.ts.

import { randomBytes } from 'node:crypto';
import { normalizeIp } from './network';

export type SecuritySettings = {
  qrEnabled: boolean;
  networkEnabled: boolean;
  qrTtlSeconds: number;
  requireClockIn: boolean;
  requireClockOut: boolean;
  requireBreakStart: boolean;
  requireBreakEnd: boolean;
  logRetentionDays: number;
  failureAlertThreshold: number;
};

export const DEFAULT_SECURITY: SecuritySettings = {
  qrEnabled: false, networkEnabled: false, qrTtlSeconds: 30, requireClockIn: true, requireClockOut: true,
  requireBreakStart: false, requireBreakEnd: false, logRetentionDays: 90, failureAlertThreshold: 3,
};

const int = (v: unknown, def: number, min: number, max: number) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : def;
};
const bool = (v: unknown, def: boolean) => (typeof v === 'boolean' ? v : def);

export function readSecuritySettings(row: any = {}): SecuritySettings {
  const d = DEFAULT_SECURITY;
  return {
    qrEnabled: bool(row.qrEnabled, d.qrEnabled),
    networkEnabled: bool(row.networkEnabled, d.networkEnabled),
    qrTtlSeconds: int(row.qrTtlSeconds, d.qrTtlSeconds, 15, 120),
    requireClockIn: bool(row.requireClockIn, d.requireClockIn),
    requireClockOut: bool(row.requireClockOut, d.requireClockOut),
    requireBreakStart: bool(row.requireBreakStart, d.requireBreakStart),
    requireBreakEnd: bool(row.requireBreakEnd, d.requireBreakEnd),
    logRetentionDays: int(row.logRetentionDays, d.logRetentionDays, 7, 730),
    failureAlertThreshold: int(row.failureAlertThreshold, d.failureAlertThreshold, 2, 20),
  };
}

export const VERIFIED_ACTIONS = ['clock_in', 'clock_out', 'break_start', 'break_end'] as const;
export type VerifiedAction = (typeof VERIFIED_ACTIONS)[number];

const REQUIRE_KEY: Record<VerifiedAction, keyof SecuritySettings> = {
  clock_in: 'requireClockIn', clock_out: 'requireClockOut', break_start: 'requireBreakStart', break_end: 'requireBreakEnd',
};

/** Which on-site checks an action needs under the settings. Views and correction requests never need them. */
export function requirementFor(action: string, s: SecuritySettings) {
  if (!(VERIFIED_ACTIONS as readonly string[]).includes(action)) return { qr: false, network: false };
  const required = !!s[REQUIRE_KEY[action as VerifiedAction]];
  return { qr: required && s.qrEnabled, network: required && s.networkEnabled };
}

export function requirements(s: SecuritySettings) {
  return Object.fromEntries(VERIFIED_ACTIONS.map((a) => [a, requirementFor(a, s)])) as Record<VerifiedAction, { qr: boolean; network: boolean }>;
}

/**
 * QR timing: a code is accepted for ttl seconds after it is issued; the kiosk swaps to a new one earlier
 * (ttl − 10 s, at least 10 s), so a code scanned just before the swap is still accepted.
 */
export function qrTiming(issuedAtMs: number, ttlSeconds: number) {
  const ttl = ttlSeconds * 1000;
  return { expiresAt: issuedAtMs + ttl, rotateAt: issuedAtMs + Math.max(10_000, ttl - 10_000) };
}

/** Why a token can't be used now, or null when it can. */
export function tokenProblem(token: { expiresAt: any; revokedAt?: any } | null, kioskStatus: string | null, nowMs: number) {
  if (!token) return 'qr_invalid';
  if (token.revokedAt || kioskStatus !== 'active') return 'kiosk_unavailable';
  if (new Date(token.expiresAt).getTime() <= nowMs) return 'qr_expired';
  return null;
}

// Unambiguous characters (no 0/O, 1/I/L).
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** One-time kiosk enrollment code: 10 characters (about 49 bits), shown once to the Admin. */
export function enrollmentCode(): string {
  const bytes = randomBytes(10);
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

/** Normalises a typed code (case, spaces, dashes) before hashing. */
export function normalizeCode(v: unknown) {
  return String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** IP for logs and lists: IPv4 keeps 3 octets, IPv6 keeps the first 3 groups. */
export function maskIp(raw: unknown) {
  const ip = normalizeIp(raw);
  if (!ip) return null;
  if (!ip.includes(':')) return ip.replace(/\.\d+$/, '.x');
  return `${ip.split(':').slice(0, 3).join(':')}:…`;
}

export function isPrivateOrLoopback(raw: unknown) {
  const ip = normalizeIp(raw);
  if (!ip) return false;
  return /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(ip) || ip === '0:0:0:0:0:0:0:1' || /^f[cd]/.test(ip) || /^fe80:/.test(ip);
}

export const KIOSK_COOKIE = 'bw_attendance_kiosk';

/** Set-Cookie header for the kiosk credential: HttpOnly, SameSite=Strict, sent only to the API. */
export function kioskCookie(value: string, opts: { secure: boolean; maxAgeDays?: number }) {
  const maxAge = value ? (opts.maxAgeDays ?? 400) * 86400 : 0;
  return [`${KIOSK_COOKIE}=${value}`, 'Path=/api', `Max-Age=${maxAge}`, 'HttpOnly', 'SameSite=Strict', opts.secure ? 'Secure' : ''].filter(Boolean).join('; ');
}

/** "<kioskId>.<secret>" from the Cookie header, or null. */
export function readKioskCookie(header: unknown): { kioskId: string; secret: string } | null {
  const m = String(header ?? '').split(/;\s*/).map((p) => p.split('=')).find(([k]) => k === KIOSK_COOKIE);
  const v = m ? m.slice(1).join('=') : '';
  const parts = v.match(/^(\d{1,20})\.([A-Za-z0-9_-]{43})$/);
  return parts ? { kioskId: parts[1], secret: parts[2] } : null;
}

export const ONSITE_MESSAGES: Record<string, string> = {
  qr_missing: 'Scan the QR code on the studio kiosk to continue.',
  qr_invalid: "That isn't a valid attendance QR code. Scan the code shown on the studio kiosk.",
  qr_expired: 'This QR code has expired. Scan the new code on the kiosk.',
  qr_used: "You've already used this QR code. Wait for the kiosk to show a new code, then scan again.",
  kiosk_unavailable: 'This kiosk is not available for attendance right now. Ask an Admin or Manager for help.',
  network: 'You need to be on the studio network (Wi-Fi) to do this. Connect to the studio Wi-Fi and try again.',
  network_unconfigured: 'Studio network verification is on but no approved network is set up for this location. Ask an Admin.',
};
