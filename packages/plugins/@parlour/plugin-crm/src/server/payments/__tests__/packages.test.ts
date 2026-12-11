import { describe, expect, it } from 'vitest';
import { expiryFor, purchaseState, remainingCredits } from '../packages';

describe('package helpers', () => {
  it('expiry is N calendar months after purchase (end of month kept), or never', () => {
    expect(expiryFor(new Date('2026-12-11T10:00:00Z'), 12)?.toISOString()).toBe('2027-12-11T10:00:00.000Z');
    expect(expiryFor(new Date('2027-01-31T10:00:00Z'), 1)?.toISOString()).toBe('2027-02-28T10:00:00.000Z');
    expect(expiryFor(new Date(), null)).toBeNull();
  });
  it('returned credits come back; expired active packages read as expired', () => {
    expect(remainingCredits(3, [{ status: 'used' }, { status: 'returned' }])).toBe(2);
    expect(remainingCredits(1, [{ status: 'used' }, { status: 'used' }])).toBe(0);
    expect(purchaseState({ status: 'active', expiresAt: new Date(Date.now() - 1) })).toBe('expired');
    expect(purchaseState({ status: 'active', expiresAt: null })).toBe('active');
    expect(purchaseState({ status: 'refunded', expiresAt: null })).toBe('refunded');
  });
});
