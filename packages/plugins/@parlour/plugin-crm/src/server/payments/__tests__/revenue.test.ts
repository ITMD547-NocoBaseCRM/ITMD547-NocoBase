import { describe, expect, it } from 'vitest';
import { attribute, breakdown, methodOf, moneyOf, ownCategory, resolveRange, startOfDay, validTimeZone, ymdIn } from '../revenue';

describe('money rule (shared by Statistics and the Payments overview)', () => {
  it('counts received and returned money once', () => {
    expect(moneyOf({ status: 'paid', amountCents: 5000, type: 'service' })).toEqual({ receivedCents: 5000, refundedCents: 0 });
    expect(moneyOf({ status: 'refunded', amountCents: -2000, type: 'refund' })).toEqual({ receivedCents: 0, refundedCents: 2000 });
    expect(moneyOf({ status: 'paid', amountCents: 2000, type: 'refund' })).toEqual({ receivedCents: 0, refundedCents: 2000 }); // older sample refund
    expect(moneyOf({ status: 'refunded', amountCents: 3000, type: 'deposit' })).toEqual({ receivedCents: 3000, refundedCents: 3000 }); // older reversed payment
    expect(moneyOf({ status: 'pending', amountCents: 7000 })).toEqual({ receivedCents: 0, refundedCents: 0 });
    expect(moneyOf({ status: 'failed', amountCents: 7000 })).toEqual({ receivedCents: 0, refundedCents: 0 });
  });
});

describe('categories and methods', () => {
  it('classifies payments by type and links', () => {
    expect(ownCategory({ id: 1, amount: 1, paymentType: 'deposit' })).toBe('services');
    expect(ownCategory({ id: 1, amount: 1, paymentType: null, appointmentId: 5 })).toBe('services');
    expect(ownCategory({ id: 1, amount: 1, paymentType: 'membership' })).toBe('memberships');
    expect(ownCategory({ id: 1, amount: 1, paymentType: 'package' })).toBe('packages');
    expect(ownCategory({ id: 1, amount: 1, paymentType: 'tip', appointmentId: 5 })).toBe('tips');
    expect(ownCategory({ id: 1, amount: 1, paymentType: 'gift' })).toBe('other');
    expect(methodOf({ id: 1, amount: 1, paymentProvider: 'stripe', paymentMethod: null })).toBe('online');
    expect(methodOf({ id: 1, amount: 1, paymentMethod: 'card' })).toBe('card');
    expect(methodOf({ id: 1, amount: 1, paymentMethod: 'cash' })).toBe('cash');
    expect(methodOf({ id: 1, amount: 1, paymentMethod: null })).toBe('other');
  });

  it('a refund takes its category and method from the original, else from its own links', () => {
    const originals = new Map([['9', { id: 9, amount: 49, paymentType: 'membership', paymentProvider: 'stripe' }]]);
    expect(attribute({ id: 10, amount: -49, status: 'refunded', paymentType: 'refund', refundOfPaymentId: 9, paymentMethod: 'cash' }, originals)).toEqual({ category: 'memberships', method: 'online' });
    expect(attribute({ id: 11, amount: 20, status: 'paid', paymentType: 'refund', appointmentId: 3, paymentMethod: 'card' }, originals)).toEqual({ category: 'services', method: 'card' });
    expect(attribute({ id: 12, amount: -5, status: 'refunded', paymentType: 'refund', paymentMethod: 'cash' }, originals)).toEqual({ category: 'other', method: 'cash' });
  });
});

describe('breakdown', () => {
  it('uses the salon time zone for days, months for long ranges, and shares of net', () => {
    expect(validTimeZone('America/Chicago')).toBe('America/Chicago');
    expect(validTimeZone('Nowhere/Here')).toBeNull();
    expect(ymdIn(Date.parse('2026-12-02T05:30:00Z'), 'America/Chicago')).toBe('2026-12-01');
    const rows = [
      { id: 1, amount: 100, status: 'paid', paymentType: 'service', paymentMethod: 'cash', paymentDate: '2026-01-15T18:00:00Z' },
      { id: 2, amount: 300, status: 'paid', paymentType: 'membership', paymentMethod: 'card', paymentDate: '2026-03-15T18:00:00Z' },
    ];
    const r = breakdown(rows, new Map(), { from: new Date('2026-01-01T06:00:00Z'), to: new Date('2026-07-01T05:00:00Z'), tz: 'America/Chicago' });
    expect(r.grouping).toBe('month');
    expect(r.periods.map((p) => p.key)).toEqual(['2026-01', '2026-03']);
    expect(r.categories.find((c) => c.key === 'memberships')!.shareOfNet).toBe(75);
    expect(r.totals).toMatchObject({ netCents: 40000, feesCents: 0, feesMissing: 0, netAfterFeesCents: 40000 });
  });

  it('has no shares when nothing was earned', () => {
    const r = breakdown([], new Map(), { from: new Date('2026-12-01T06:00:00Z'), to: new Date('2026-12-08T06:00:00Z'), tz: 'America/Chicago' });
    expect(r.categories.every((c) => c.shareOfNet === null)).toBe(true);
    expect(r.periods).toEqual([]);
  });
});

describe('ranges in the salon calendar', () => {
  it('resolves presets from the business date', () => {
    expect(resolveRange({ preset: 'thisMonth' }, '2026-12-11')).toEqual({ start: '2026-12-01', end: '2026-12-11' });
    expect(resolveRange({ preset: 'lastMonth' }, '2026-01-15')).toEqual({ start: '2025-12-01', end: '2025-12-31' });
    expect(resolveRange({ preset: 'last3' }, '2026-02-10')).toEqual({ start: '2025-12-01', end: '2026-02-10' });
    expect(resolveRange({ preset: 'thisYear' }, '2026-12-11')).toEqual({ start: '2026-01-01', end: '2026-12-11' });
    expect(resolveRange({ start: '2026-12-01', end: '2026-12-01' }, '2026-12-11')).toEqual({ start: '2026-12-01', end: '2026-12-01' });
    expect(() => resolveRange({ start: '', end: '2026-12-01' }, '2026-12-11')).toThrow('Choose a start date');
    expect(() => resolveRange({ start: '2026-13-01', end: '2026-12-01' }, '2026-12-11')).toThrow('Choose a start date');
  });

  it('starts a day at local midnight, also across daylight saving', () => {
    expect(startOfDay('2026-12-01', 'America/Chicago').toISOString()).toBe('2026-12-01T06:00:00.000Z');
    expect(startOfDay('2026-07-01', 'America/Chicago').toISOString()).toBe('2026-07-01T05:00:00.000Z');
    expect(startOfDay('2026-03-08', 'America/Chicago').toISOString()).toBe('2026-03-08T06:00:00.000Z');
    expect(startOfDay('2026-03-09', 'America/Chicago').toISOString()).toBe('2026-03-09T05:00:00.000Z');
  });
});
