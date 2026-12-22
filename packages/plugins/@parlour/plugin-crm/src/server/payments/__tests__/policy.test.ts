import { describe, expect, it } from 'vitest';
import { DEFAULT_PAYMENT_SETTINGS, bookingOptions, depositFor, readPaymentSettings, validateSettings } from '../policy';

const on = readPaymentSettings({ onlinePaymentsEnabled: true });

describe('payment policy', () => {
  it('starts with online payments off and no deposit', () => {
    expect(DEFAULT_PAYMENT_SETTINGS.onlinePaymentsEnabled).toBe(false);
    expect(depositFor(12000, DEFAULT_PAYMENT_SETTINGS)).toBeNull();
    expect(bookingOptions(12000, DEFAULT_PAYMENT_SETTINGS, true).map((o) => o.key)).toEqual(['studio']);
  });
  it('offers full and studio when online is on but no deposit is approved', () => {
    expect(bookingOptions(12000, on, true).map((o) => o.key)).toEqual(['full', 'studio']);
    expect(bookingOptions(12000, on, false).map((o) => o.key)).toEqual(['studio']); // Stripe not configured
  });
  it('computes deposits within the total and limits', () => {
    const pct = readPaymentSettings({ onlinePaymentsEnabled: true, depositType: 'percent', depositPercentBasisPoints: 2500 });
    expect(depositFor(12000, pct)).toBe(3000);
    const opts = bookingOptions(12000, pct, true);
    expect(opts.find((o) => o.key === 'deposit')).toMatchObject({ dueTodayCents: 3000, remainingCents: 9000 });
    const fixed = readPaymentSettings({ depositType: 'fixed', depositFixedCents: 5000 });
    expect(depositFor(3000, fixed)).toBeNull(); // deposit ≥ total → not a deposit
    const capped = readPaymentSettings({ depositType: 'percent', depositPercentBasisPoints: 5000, depositMaxCents: 4000, depositMinCents: 1000 });
    expect(depositFor(20000, capped)).toBe(4000);
    expect(depositFor(1500, capped)).toBe(1000);
  });
  it('never charges for fully covered bookings', () => {
    expect(bookingOptions(0, on, true)).toEqual([{ key: 'studio', label: 'Nothing to pay', dueTodayCents: 0, remainingCents: 0 }]);
  });
  it('rejects unusable settings', () => {
    expect(validateSettings(readPaymentSettings({ depositType: 'fixed' }))).toContain('Enter the fixed deposit amount.');
    expect(validateSettings(readPaymentSettings({ allowPayInFull: false, allowDeposit: false, allowPayAtStudio: false })).length).toBe(1);
    expect(readPaymentSettings({ reservationMinutes: 10 }).reservationMinutes).toBe(30);
  });
});
