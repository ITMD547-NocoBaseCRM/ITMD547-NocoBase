import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SECURITY, enrollmentCode, isPrivateOrLoopback, kioskCookie, maskIp, normalizeCode, qrTiming, readKioskCookie,
  readSecuritySettings, requirementFor, tokenProblem,
} from '../onsite-core';

describe('security settings', () => {
  it('defaults: both checks off, clock-in/out required, breaks optional, 30 s codes', () => {
    expect(readSecuritySettings({})).toEqual(DEFAULT_SECURITY);
    expect(DEFAULT_SECURITY).toMatchObject({ qrEnabled: false, networkEnabled: false, qrTtlSeconds: 30, requireClockIn: true, requireClockOut: true, requireBreakStart: false, requireBreakEnd: false });
  });
  it('rejects out-of-range values', () => {
    expect(readSecuritySettings({ qrTtlSeconds: 2, logRetentionDays: 99999 })).toMatchObject({ qrTtlSeconds: 30, logRetentionDays: 90 });
    expect(readSecuritySettings({ qrTtlSeconds: 60 }).qrTtlSeconds).toBe(60);
  });
});

describe('requirements', () => {
  const on = readSecuritySettings({ qrEnabled: true, networkEnabled: true });
  it('applies per action', () => {
    expect(requirementFor('clock_in', on)).toEqual({ qr: true, network: true });
    expect(requirementFor('clock_out', on)).toEqual({ qr: true, network: true });
    expect(requirementFor('break_start', on)).toEqual({ qr: false, network: false });
    expect(requirementFor('break_end', readSecuritySettings({ qrEnabled: true, requireBreakEnd: true }))).toEqual({ qr: true, network: false });
  });
  it('never applies to views or correction requests', () => {
    expect(requirementFor('view', on)).toEqual({ qr: false, network: false });
    expect(requirementFor('request_correction', on)).toEqual({ qr: false, network: false });
  });
  it('nothing is required while the checks are off', () => expect(requirementFor('clock_in', DEFAULT_SECURITY)).toEqual({ qr: false, network: false }));
});

describe('QR tokens', () => {
  it('rotate before they expire', () => {
    expect(qrTiming(0, 30)).toEqual({ expiresAt: 30_000, rotateAt: 20_000 });
    expect(qrTiming(0, 15)).toEqual({ expiresAt: 15_000, rotateAt: 10_000 });
  });
  it('are rejected when unknown, expired, revoked or from an inactive kiosk', () => {
    const now = 1_000_000;
    expect(tokenProblem(null, 'active', now)).toBe('qr_invalid');
    expect(tokenProblem({ expiresAt: now - 1 }, 'active', now)).toBe('qr_expired');
    expect(tokenProblem({ expiresAt: now + 5000, revokedAt: now - 10 }, 'active', now)).toBe('kiosk_unavailable');
    expect(tokenProblem({ expiresAt: now + 5000 }, 'revoked', now)).toBe('kiosk_unavailable');
    expect(tokenProblem({ expiresAt: now + 5000 }, 'active', now)).toBeNull();
  });
});

describe('kiosk enrollment and credential', () => {
  it('codes are 10 unambiguous characters', () => {
    const c = enrollmentCode();
    expect(c).toMatch(/^[A-HJKMNP-Z2-9]{10}$/);
    expect(normalizeCode(` ${c.slice(0, 5).toLowerCase()}-${c.slice(5)} `)).toBe(c);
  });
  it('cookie is HttpOnly, SameSite=Strict, API-only and Secure on HTTPS', () => {
    const h = kioskCookie('12.abc', { secure: true });
    expect(h).toContain('HttpOnly');
    expect(h).toContain('SameSite=Strict');
    expect(h).toContain('Path=/api');
    expect(h).toContain('Secure');
    expect(kioskCookie('', { secure: false })).toContain('Max-Age=0');
  });
  it('reads only a well-formed credential', () => {
    const secret = 'a'.repeat(43);
    expect(readKioskCookie(`x=1; bw_attendance_kiosk=42.${secret}; y=2`)).toEqual({ kioskId: '42', secret });
    expect(readKioskCookie('bw_attendance_kiosk=42.short')).toBeNull();
    expect(readKioskCookie('')).toBeNull();
  });
});

describe('IP display', () => {
  it('masks IPs in logs', () => {
    expect(maskIp('203.0.113.77')).toBe('203.0.113.x');
    expect(maskIp('2001:db8:abcd:12::5')).toBe('2001:db8:abcd:…');
    expect(maskIp('nope')).toBeNull();
  });
  it('spots private and loopback addresses (a sign of a missing proxy setting)', () => {
    expect(isPrivateOrLoopback('127.0.0.1')).toBe(true);
    expect(isPrivateOrLoopback('::1')).toBe(true);
    expect(isPrivateOrLoopback('172.18.0.1')).toBe(true);
    expect(isPrivateOrLoopback('203.0.113.7')).toBe(false);
  });
});
