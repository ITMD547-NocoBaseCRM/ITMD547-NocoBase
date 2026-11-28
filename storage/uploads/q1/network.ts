// Studio network verification helpers: IP parsing, CIDR matching and trusted client-IP resolution.
// Pure (node:net and node:crypto only); unit-tested in __tests__/network.test.ts.

import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';

// ------------------------------------------------------------------ tokens

/** 32 random bytes from the OS CSPRNG, base64url (43 characters). */
export function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

/** SHA-256 (hex) of a token: only hashes are stored. */
export function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export const QR_PREFIX = 'BWATT1:';
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** The token inside a scanned QR text ("BWATT1:<token>"), or null if it is not an attendance code. */
export function tokenFromQr(text: unknown): string | null {
  const s = String(text ?? '').trim();
  const t = s.startsWith(QR_PREFIX) ? s.slice(QR_PREFIX.length) : s;
  return TOKEN_RE.test(t) ? t : null;
}

// ------------------------------------------------------------------ IP addresses

type Parsed = { version: 4 | 6; value: bigint };

/** Normalises an address: trims, drops an IPv6 zone and brackets, turns IPv4-mapped IPv6 (::ffff:a.b.c.d) into IPv4. */
export function normalizeIp(raw: unknown): string | null {
  let s = String(raw ?? '').trim();
  if (!s) return null;
  if (s.startsWith('[') && s.includes(']')) s = s.slice(1, s.indexOf(']'));
  s = s.replace(/%.*$/, '');
  const mapped = s.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (mapped) s = mapped[1];
  const version = isIP(s);
  if (!version) return null;
  return version === 4 ? s : parseIp(s) ? formatV6(parseIp(s)!.value) : null;
}

function parseIp(s: string): Parsed | null {
  const v = isIP(s);
  if (v === 4) {
    const parts = s.split('.').map(Number);
    if (parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
    return { version: 4, value: parts.reduce((a, p) => (a << 8n) + BigInt(p), 0n) };
  }
  if (v === 6) {
    let text = s;
    // Embedded IPv4 tail (e.g. ::ffff:1.2.3.4 or 64:ff9b::1.2.3.4)
    const tail = text.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (tail) {
      const p4 = parseIp(tail[1]);
      if (!p4) return null;
      const hi = Number((p4.value >> 16n) & 0xffffn).toString(16);
      const lo = Number(p4.value & 0xffffn).toString(16);
      text = text.slice(0, -tail[1].length) + `${hi}:${lo}`;
    }
    const [head, rest] = text.split('::');
    const a = head ? head.split(':') : [];
    const b = rest !== undefined && rest !== '' ? rest.split(':') : [];
    const fill = text.includes('::') ? 8 - a.length - b.length : 0;
    const groups = [...a, ...Array(fill).fill('0'), ...b];
    if (groups.length !== 8) return null;
    return { version: 6, value: groups.reduce((acc, g) => (acc << 16n) + BigInt(parseInt(g || '0', 16)), 0n) };
  }
  return null;
}

function formatV6(value: bigint) {
  const groups: string[] = [];
  for (let i = 7; i >= 0; i -= 1) groups.push(((value >> BigInt(i * 16)) & 0xffffn).toString(16));
  return groups.join(':');
}

export type NetworkEntry = { version: 4 | 6; base: bigint; prefix: number; text: string };

/** Parses an approved entry: a single address or a CIDR range (IPv4 or IPv6). Null when invalid. */
export function parseEntry(raw: unknown): NetworkEntry | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const [addr, len] = s.split('/');
  const ip = normalizeIp(addr);
  if (!ip) return null;
  const p = parseIp(ip)!;
  const bits = p.version === 4 ? 32 : 128;
  const prefix = len === undefined ? bits : Number(len);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits || (len !== undefined && !/^\d+$/.test(len))) return null;
  // Very broad ranges are almost certainly a mistake for a studio network.
  if ((p.version === 4 && prefix < 16) || (p.version === 6 && prefix < 32)) return null;
  const mask = prefix === 0 ? 0n : ((1n << BigInt(bits)) - 1n) ^ ((1n << BigInt(bits - prefix)) - 1n);
  return { version: p.version, base: p.value & mask, prefix, text: prefix === bits ? ip : `${p.version === 4 ? ip : formatV6(p.value & mask)}/${prefix}` };
}

/** True when the address is in any of the approved entries. */
export function ipAllowed(ip: unknown, entries: unknown[]): boolean {
  const norm = normalizeIp(ip);
  if (!norm) return false;
  const p = parseIp(norm)!;
  for (const raw of entries || []) {
    const e = parseEntry(raw);
    if (!e || e.version !== p.version) continue;
    const bits = e.version === 4 ? 32 : 128;
    const mask = e.prefix === 0 ? 0n : ((1n << BigInt(bits)) - 1n) ^ ((1n << BigInt(bits - e.prefix)) - 1n);
    if ((p.value & mask) === e.base) return true;
  }
  return false;
}

/**
 * The client IP the server can trust.
 * - Without trusted proxies: the TCP peer address. Forwarding headers are ignored completely.
 * - With trusted proxies (ATTENDANCE_TRUSTED_PROXIES): only when the TCP peer is one of them, X-Forwarded-For is read
 *   from right to left, skipping trusted proxies; the first untrusted address is the client. A header sent by the
 *   client itself (peer not trusted) is never used, and spoofed entries on the left are never reached.
 */
export function resolveClientIp(peer: unknown, forwardedFor: unknown, trustedProxies: string[]): string | null {
  const remote = normalizeIp(peer);
  if (!remote) return null;
  if (!trustedProxies.length || !ipAllowed(remote, trustedProxies)) return remote;
  const chain = String(forwardedFor ?? '').split(',').map((x) => normalizeIp(x)).filter(Boolean) as string[];
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    if (!ipAllowed(chain[i], trustedProxies)) return chain[i];
  }
  return chain[0] || remote;
}

/** Trusted proxies from the environment: comma-separated addresses / CIDR ranges (invalid entries ignored). */
export function trustedProxiesFromEnv(value = process.env.ATTENDANCE_TRUSTED_PROXIES || ''): string[] {
  return value.split(',').map((s) => s.trim()).filter((s) => !!parseEntry(s));
}
