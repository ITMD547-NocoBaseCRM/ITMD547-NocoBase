// Money helpers. Amounts are handled as integer minor units (cents) everywhere in the payment code; database
// decimals ("75.00") and Stripe amounts (7500) are converted exactly, without floating-point arithmetic.

const DECIMAL_RE = /^(-)?(\d{1,12})(?:\.(\d{1,2}))?$/;

/** "75" / "75.5" / "75.00" / 75 / -12.3 → cents. Throws on anything that isn't an exact 2-decimal amount. */
export function toCents(value: unknown): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Invalid amount');
    value = value.toFixed(2); // numbers only ever come from numeric(12,2) columns; toFixed avoids 0.1+0.2 drift
  }
  const m = String(value ?? '').trim().match(DECIMAL_RE);
  if (!m) throw new Error('Invalid amount');
  const cents = Number(m[2]) * 100 + Number((m[3] || '0').padEnd(2, '0'));
  return m[1] ? -cents : cents;
}

/** cents → "75.00" (for numeric(12,2) columns). */
export function fromCents(cents: number): string {
  if (!Number.isSafeInteger(cents)) throw new Error('Invalid cents');
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** cents → "$75.00" */
export function formatCents(cents: number, currency = 'usd'): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: currency.toUpperCase() }).format(cents / 100);
}

/** Percentage of an amount in cents, rounded half-up to the cent. basisPoints: 2500 = 25%. */
export function percentOf(cents: number, basisPoints: number): number {
  if (!Number.isSafeInteger(cents) || !Number.isSafeInteger(basisPoints)) throw new Error('Invalid input');
  return Math.floor((cents * basisPoints + 5000) / 10000);
}

export function sumCents(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}
