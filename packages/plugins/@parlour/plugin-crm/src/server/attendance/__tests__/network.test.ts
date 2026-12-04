import { describe, expect, it } from 'vitest';
import { ipAllowed, normalizeIp, parseEntry, randomToken, resolveClientIp, sha256, tokenFromQr, trustedProxiesFromEnv } from '../network';

describe('tokens', () => {
  it('are 43-character base64url values from 32 random bytes; stored as SHA-256', () => {
    const t = randomToken();
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken()).not.toBe(t);
    expect(sha256(t)).toMatch(/^[0-9a-f]{64}$/);
  });
  it('reads only attendance QR codes', () => {
    const t = randomToken();
    expect(tokenFromQr(`BWATT1:${t}`)).toBe(t);
    expect(tokenFromQr('https://example.com')).toBeNull();
    expect(tokenFromQr('BWATT1:short')).toBeNull();
  });
});

describe('normalizeIp', () => {
  it('normalises IPv4, IPv6 and IPv4-mapped IPv6', () => {
    expect(normalizeIp(' 203.0.113.7 ')).toBe('203.0.113.7');
    expect(normalizeIp('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(normalizeIp('2001:DB8::1')).toBe('2001:db8:0:0:0:0:0:1');
    expect(normalizeIp('[2001:db8::1]')).toBe('2001:db8:0:0:0:0:0:1');
    expect(normalizeIp('fe80::1%eth0')).toBe('fe80:0:0:0:0:0:0:1');
    expect(normalizeIp('999.1.1.1')).toBeNull();
    expect(normalizeIp('not-an-ip')).toBeNull();
  });
});

describe('approved networks', () => {
  it('validates entries and rejects absurdly broad ranges', () => {
    expect(parseEntry('203.0.113.7')?.text).toBe('203.0.113.7');
    expect(parseEntry('203.0.113.0/24')?.text).toBe('203.0.113.0/24');
    expect(parseEntry('2001:db8:abcd::/48')?.text).toBe('2001:db8:abcd:0:0:0:0:0/48');
    expect(parseEntry('0.0.0.0/0')).toBeNull();
    expect(parseEntry('10.0.0.0/8')).toBeNull();
    expect(parseEntry('1.2.3.4/33')).toBeNull();
    expect(parseEntry('garbage')).toBeNull();
  });
  it('matches single addresses and ranges, IPv4 and IPv6', () => {
    const list = ['203.0.113.7', '198.51.100.0/24', '2001:db8:abcd::/48'];
    expect(ipAllowed('203.0.113.7', list)).toBe(true);
    expect(ipAllowed('::ffff:203.0.113.7', list)).toBe(true);
    expect(ipAllowed('203.0.113.8', list)).toBe(false);
    expect(ipAllowed('198.51.100.200', list)).toBe(true);
    expect(ipAllowed('2001:db8:abcd:12::5', list)).toBe(true);
    expect(ipAllowed('2001:db8:abce::5', list)).toBe(false);
    expect(ipAllowed('garbage', list)).toBe(false);
  });
});

describe('resolveClientIp', () => {
  it('ignores forwarding headers when no proxy is trusted (spoofing has no effect)', () => {
    expect(resolveClientIp('198.18.0.9', '203.0.113.7', [])).toBe('198.18.0.9');
  });
  it('ignores forwarding headers from an untrusted peer', () => {
    expect(resolveClientIp('198.18.0.9', '203.0.113.7', ['127.0.0.1'])).toBe('198.18.0.9');
  });
  it('reads X-Forwarded-For right to left behind a trusted proxy; spoofed left entries are never used', () => {
    expect(resolveClientIp('127.0.0.1', '203.0.113.7', ['127.0.0.1'])).toBe('203.0.113.7');
    expect(resolveClientIp('::ffff:127.0.0.1', '1.1.1.1, 198.18.0.9', ['127.0.0.1'])).toBe('198.18.0.9');
    expect(resolveClientIp('10.0.0.5', '203.0.113.7, 10.0.1.2', ['10.0.0.0/16'])).toBe('203.0.113.7');
  });
  it('reads trusted proxies from the environment', () => expect(trustedProxiesFromEnv('127.0.0.1, bogus, 10.0.0.0/16')).toEqual(['127.0.0.1', '10.0.0.0/16']));
});
