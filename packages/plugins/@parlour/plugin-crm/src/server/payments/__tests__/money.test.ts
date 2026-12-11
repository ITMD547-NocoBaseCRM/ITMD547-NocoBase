import { describe, expect, it } from 'vitest';
import { formatCents, fromCents, percentOf, toCents } from '../money';

describe('money', () => {
  it('converts decimals to cents exactly', () => {
    expect(toCents('75.00')).toBe(7500);
    expect(toCents('139')).toBe(13900);
    expect(toCents('0.1')).toBe(10);
    expect(toCents(0.1 + 0.2)).toBe(30);
    expect(toCents('-12.5')).toBe(-1250);
    expect(() => toCents('1.234')).toThrow();
    expect(() => toCents('abc')).toThrow();
  });
  it('converts cents back to decimals and formats', () => {
    expect(fromCents(7500)).toBe('75.00');
    expect(fromCents(5)).toBe('0.05');
    expect(fromCents(-1250)).toBe('-12.50');
    expect(formatCents(13900)).toBe('$139.00');
  });
  it('takes percentages with half-up rounding', () => {
    expect(percentOf(12000, 2500)).toBe(3000);
    expect(percentOf(999, 2500)).toBe(250); // 249.75 → 250
    expect(percentOf(1001, 3333)).toBe(334);
  });
});
