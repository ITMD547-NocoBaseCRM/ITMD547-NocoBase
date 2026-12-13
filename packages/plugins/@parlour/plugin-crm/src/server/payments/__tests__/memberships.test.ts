import { describe, expect, it } from 'vitest';
import { membershipStatusFor, salonDate, trialEndFor } from '../memberships';

describe('membership helpers', () => {
  it('maps Stripe statuses to CRM statuses (retrying or unpaid = paused)', () => {
    expect(membershipStatusFor('active')).toBe('active');
    expect(membershipStatusFor('trialing')).toBe('active');
    expect(membershipStatusFor('past_due')).toBe('paused');
    expect(membershipStatusFor('unpaid')).toBe('paused');
    expect(membershipStatusFor('canceled')).toBe('cancelled');
  });
  it('uses the salon time zone for date-only fields', () => {
    expect(salonDate(Date.UTC(2026, 11, 12, 3, 0) / 1000)).toBe('2026-12-11'); // 9 pm Chicago
    expect(salonDate(null)).toBeNull();
  });
  it('charges a switching member first on a future paid-through date only', () => {
    const now = new Date('2026-12-10T18:00:00Z');
    expect(trialEndFor('2026-12-20', now)?.toISOString()).toBe('2026-12-20T12:00:00.000Z');
    expect(trialEndFor('2026-12-11', now)).toBeNull(); // too close: charge now
    expect(trialEndFor('2026-11-01', now)).toBeNull();
    expect(trialEndFor(null, now)).toBeNull();
  });
});
