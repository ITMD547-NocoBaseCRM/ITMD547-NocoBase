import { describe, expect, it } from 'vitest';
import { LOOKUP_REPLY, contactMatches, normalizeReference, parseContact } from '../lookup';

describe('manage-link lookup', () => {
  it('accepts references however they are typed', () => {
    expect(normalizeReference('BW-7KQ4MZ')).toBe('BW-7KQ4MZ');
    expect(normalizeReference(' bw 7kq4mz ')).toBe('BW-7KQ4MZ');
    expect(normalizeReference('7kq4mz')).toBe('BW-7KQ4MZ');
    expect(normalizeReference('BW-7KQ4M0')).toBeNull(); // 0 is not in the alphabet
    expect(normalizeReference('BW-123')).toBeNull();
    expect(normalizeReference('')).toBeNull();
  });
  it('reads an email or a phone number', () => {
    expect(parseContact(' Jane@Example.com ')).toEqual({ kind: 'email', value: 'jane@example.com' });
    expect(parseContact('(312) 555-0101')).toEqual({ kind: 'phone', value: '3125550101' });
    expect(parseContact('+1 312 555 0101')).toEqual({ kind: 'phone', value: '3125550101' });
    expect(parseContact('not-an-email@')).toBeNull();
    expect(parseContact('555-01')).toBeNull();
  });
  it('matches only the contact on the customer record', () => {
    const customer = { email: 'jane@example.com', phone: '312-555-0101' };
    expect(contactMatches({ kind: 'email', value: 'jane@example.com' }, customer)).toBe(true);
    expect(contactMatches({ kind: 'email', value: 'other@example.com' }, customer)).toBe(false);
    expect(contactMatches({ kind: 'phone', value: '3125550101' }, customer)).toBe(true);
    expect(contactMatches({ kind: 'phone', value: '3125550102' }, customer)).toBe(false);
    expect(contactMatches({ kind: 'phone', value: '3125550101' }, { email: 'x@y.z', phone: '' })).toBe(false);
    expect(contactMatches({ kind: 'email', value: 'jane@example.com' }, null)).toBe(false);
  });
  it('replies the same way whatever happened', () => {
    expect(LOOKUP_REPLY.message).not.toMatch(/not found|no booking|doesn't match/i);
  });
});
