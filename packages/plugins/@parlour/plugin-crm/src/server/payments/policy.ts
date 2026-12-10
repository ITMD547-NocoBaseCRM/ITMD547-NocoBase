// Payment policy: which payment options a booking may offer and how much each one charges.
// Every amount is computed here on the server from the authoritative appointment total; nothing comes from the client.
// Nothing is invented: a deposit option exists only when an approved deposit amount is configured.

import { percentOf } from './money';

export type PaymentSettings = {
  onlinePaymentsEnabled: boolean; // master switch for Stripe Checkout (also needs Stripe configured)
  allowPayInFull: boolean;
  allowDeposit: boolean;
  allowPayAtStudio: boolean;
  depositType: 'none' | 'fixed' | 'percent';
  depositFixedCents: number | null;
  depositPercentBasisPoints: number | null; // 2500 = 25%
  depositMinCents: number | null;
  depositMaxCents: number | null;
  reservationMinutes: number; // slot hold while paying (30–1440, Stripe Checkout minimum is 30)
  paymentLinksEnabled: boolean;
  cashEnabled: boolean;
  currency: string;
  cancellationRefundPolicy: 'manual_review';
  policyText: string;
};

export const DEFAULT_PAYMENT_SETTINGS: PaymentSettings = {
  onlinePaymentsEnabled: false,
  allowPayInFull: true,
  allowDeposit: true,
  allowPayAtStudio: true,
  depositType: 'none', // no approved deposit amount yet: the deposit option stays hidden
  depositFixedCents: null,
  depositPercentBasisPoints: null,
  depositMinCents: null,
  depositMaxCents: null,
  reservationMinutes: 30,
  paymentLinksEnabled: true,
  cashEnabled: true,
  currency: 'usd',
  cancellationRefundPolicy: 'manual_review',
  policyText: '',
};

const intOrNull = (v: unknown, min: number, max: number) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
};

export function readPaymentSettings(row: any = {}): PaymentSettings {
  const d = DEFAULT_PAYMENT_SETTINGS;
  const bool = (v: unknown, def: boolean) => (typeof v === 'boolean' ? v : def);
  const depositType = ['none', 'fixed', 'percent'].includes(row.depositType) ? row.depositType : d.depositType;
  return {
    onlinePaymentsEnabled: bool(row.onlinePaymentsEnabled, d.onlinePaymentsEnabled),
    allowPayInFull: bool(row.allowPayInFull, d.allowPayInFull),
    allowDeposit: bool(row.allowDeposit, d.allowDeposit),
    allowPayAtStudio: bool(row.allowPayAtStudio, d.allowPayAtStudio),
    depositType,
    depositFixedCents: intOrNull(row.depositFixedCents, 1, 10_000_000),
    depositPercentBasisPoints: intOrNull(row.depositPercentBasisPoints, 1, 10_000),
    depositMinCents: intOrNull(row.depositMinCents, 0, 10_000_000),
    depositMaxCents: intOrNull(row.depositMaxCents, 1, 10_000_000),
    reservationMinutes: intOrNull(row.reservationMinutes, 30, 1440) ?? d.reservationMinutes,
    paymentLinksEnabled: bool(row.paymentLinksEnabled, d.paymentLinksEnabled),
    cashEnabled: bool(row.cashEnabled, d.cashEnabled),
    currency: typeof row.currency === 'string' && /^[a-z]{3}$/.test(row.currency) ? row.currency : d.currency,
    cancellationRefundPolicy: 'manual_review',
    policyText: typeof row.policyText === 'string' ? row.policyText.slice(0, 4000) : '',
  };
}

/** Problems that make the settings unusable (shown on Payment Settings; saving is refused). */
export function validateSettings(s: PaymentSettings): string[] {
  const errors: string[] = [];
  if (s.depositType === 'fixed' && !s.depositFixedCents) errors.push('Enter the fixed deposit amount.');
  if (s.depositType === 'percent' && !s.depositPercentBasisPoints) errors.push('Enter the deposit percentage.');
  if (s.depositMinCents != null && s.depositMaxCents != null && s.depositMinCents > s.depositMaxCents) errors.push('The minimum deposit is higher than the maximum.');
  if (!s.allowPayInFull && !s.allowDeposit && !s.allowPayAtStudio) errors.push('Allow at least one way to pay for a booking.');
  return errors;
}

/** Deposit for an appointment total, or null when no approved deposit applies. Never more than the total. */
export function depositFor(totalCents: number, s: PaymentSettings): number | null {
  if (totalCents <= 0 || s.depositType === 'none') return null;
  let d = s.depositType === 'fixed' ? s.depositFixedCents : s.depositPercentBasisPoints ? percentOf(totalCents, s.depositPercentBasisPoints) : null;
  if (!d) return null;
  if (s.depositMinCents != null) d = Math.max(d, s.depositMinCents);
  if (s.depositMaxCents != null) d = Math.min(d, s.depositMaxCents);
  d = Math.min(d, totalCents);
  return d > 0 && d < totalCents ? d : null; // a "deposit" equal to the total is just paying in full
}

export type PaymentOption = { key: 'full' | 'deposit' | 'studio'; label: string; dueTodayCents: number; remainingCents: number };

/**
 * Options a booking can offer. online = Stripe is configured and online payments are switched on.
 * Zero-total (fully covered) bookings never create a charge: only "nothing to pay" is offered.
 */
export function bookingOptions(totalCents: number, s: PaymentSettings, online: boolean): PaymentOption[] {
  if (totalCents <= 0) return [{ key: 'studio', label: 'Nothing to pay', dueTodayCents: 0, remainingCents: 0 }];
  const out: PaymentOption[] = [];
  if (online && s.onlinePaymentsEnabled) {
    if (s.allowPayInFull) out.push({ key: 'full', label: 'Pay in full now', dueTodayCents: totalCents, remainingCents: 0 });
    const dep = s.allowDeposit ? depositFor(totalCents, s) : null;
    if (dep) out.push({ key: 'deposit', label: 'Pay a deposit now', dueTodayCents: dep, remainingCents: totalCents - dep });
  }
  if (s.allowPayAtStudio || !out.length) out.push({ key: 'studio', label: 'Pay at the studio', dueTodayCents: 0, remainingCents: totalCents });
  return out;
}
