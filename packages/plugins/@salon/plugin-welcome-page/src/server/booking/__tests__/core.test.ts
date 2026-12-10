import { describe, expect, it } from 'vitest';
import {
  birthMonthDay, bookingPrice, consentChanges, generateCode, generateReference, generateToken, hashSecret, isValidIdempotencyKey,
  isWellFormedToken, normalizeEmail, normalizePhone, onlineAvailability, parseCustomerInput, phoneKey, priceSummary,
  profileUpdates, sameHash, technicianName,
} from '../core';

const ENUMS = {
  referralSource: ['customer', 'social_media', 'google', 'walk_in', 'other', 'unknown'],
  skinProfile: ['normal', 'dry', 'oily', 'combination', 'sensitive', 'other'],
  skinSensitivities: ['fragrancesPerfumes', 'essentialOils', 'alphaHydroxyAcids', 'betaHydroxyAcidsSalicylicAcid', 'retinoidsRetinol', 'latex', 'nutsSeedOils', 'sunExposureSunburn', 'other'],
};
const TODAY = '2026-11-27';
const BASE = { firstName: ' Ada ', lastName: 'Lovelace', email: ' Ada@Example.COM ', phone: '(312) 555-0123' };

describe('tokens, codes and references', () => {
  it('generates 43-character url-safe tokens and compares hashes in constant time', () => {
    const t = generateToken();
    expect(isWellFormedToken(t)).toBe(true);
    expect(isWellFormedToken('short')).toBe(false);
    expect(sameHash(hashSecret(t, 'k'), hashSecret(t, 'k'))).toBe(true);
    expect(sameHash(hashSecret(t, 'k'), hashSecret(t, 'other'))).toBe(false);
  });
  it('codes are 6 digits; references are BW- plus 6 unambiguous characters', () => {
    expect(generateCode()).toMatch(/^\d{6}$/);
    expect(generateReference()).toMatch(/^BW-[2-9A-HJKMNP-TV-Z]{6}$/);
  });
  it('accepts uuid-like idempotency keys only', () => {
    expect(isValidIdempotencyKey('0f8fad5b-d9cb-469f-a165-70867728950e')).toBe(true);
    expect(isValidIdempotencyKey('x')).toBe(false);
    expect(isValidIdempotencyKey('a'.repeat(16) + ';drop')).toBe(false);
  });
});

describe('contact normalisation', () => {
  it('normalises email like the CRM workflow', () => expect(normalizeEmail(' Ada@Example.COM ')).toBe('ada@example.com'));
  it('accepts US and international phone numbers and rejects junk', () => {
    expect(normalizePhone('(312) 555-0123')).toEqual({ ok: true, value: '(312) 555-0123' });
    expect(normalizePhone('+44 20 7946 0958').ok).toBe(true);
    expect(normalizePhone('555-0123').ok).toBe(false);
    expect(normalizePhone('call me').ok).toBe(false);
  });
  it('compares phones by their last 10 digits', () => expect(phoneKey('+1 312-555-0123')).toBe(phoneKey('(312) 555 0123')));
});

describe('birthMonthDay', () => {
  it.each([['1990-01-05', 105], ['1990-02-14', 214], ['1990-07-20', 720], ['1990-12-25', 1225]])('%s → %i', (dob, mmdd) => {
    expect(birthMonthDay(dob)).toBe(mmdd);
  });
  it('is null without a date', () => expect(birthMonthDay(null)).toBeNull());
});

describe('parseCustomerInput', () => {
  it('requires name, email and phone and normalises them', () => {
    const r = parseCustomerInput(BASE, ENUMS, TODAY);
    expect(r.errors).toEqual({});
    expect(r.values).toMatchObject({ firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', phone: '(312) 555-0123' });
    expect(parseCustomerInput({}, ENUMS, TODAY).errors).toMatchObject({ firstName: expect.any(String), lastName: expect.any(String), email: expect.any(String), phone: expect.any(String) });
  });
  it('leaves omitted optional fields out (kept) and turns empty values into clears', () => {
    const omitted = parseCustomerInput(BASE, ENUMS, TODAY).values;
    expect('dateOfBirth' in omitted).toBe(false);
    const cleared = parseCustomerInput({ ...BASE, address: '', skinSensitivities: [], dateOfBirth: null }, ENUMS, TODAY).values;
    expect(cleared).toMatchObject({ address: null, skinSensitivities: [], dateOfBirth: null });
  });
  it('refuses future and impossible dates of birth', () => {
    expect(parseCustomerInput({ ...BASE, dateOfBirth: '2027-01-01' }, ENUMS, TODAY).errors.dateOfBirth).toMatch(/future/);
    expect(parseCustomerInput({ ...BASE, dateOfBirth: '1990-02-30' }, ENUMS, TODAY).errors.dateOfBirth).toBeTruthy();
    expect(parseCustomerInput({ ...BASE, dateOfBirth: '1990-02-14' }, ENUMS, TODAY).values.dateOfBirth).toBe('1990-02-14');
  });
  it('accepts only the collection enum values, without duplicates', () => {
    expect(parseCustomerInput({ ...BASE, referralSource: 'tiktok' }, ENUMS, TODAY).errors.referralSource).toBeTruthy();
    expect(parseCustomerInput({ ...BASE, skinSensitivities: ['latex', 'bogus'] }, ENUMS, TODAY).errors.skinSensitivities).toBeTruthy();
    expect(parseCustomerInput({ ...BASE, skinSensitivities: ['latex', 'latex', 'other'], skinSensitivitiesOther: ' Bees ' }, ENUMS, TODAY).values)
      .toMatchObject({ skinSensitivities: ['latex', 'other'], skinSensitivitiesOther: 'Bees' });
  });
  it('clears the "Other" text when Other is not selected', () => {
    const v = parseCustomerInput({ ...BASE, skinProfile: 'dry', skinProfileOther: 'x', skinSensitivities: ['latex'], skinSensitivitiesOther: 'y' }, ENUMS, TODAY).values;
    expect(v.skinProfileOther).toBeNull();
    expect(v.skinSensitivitiesOther).toBeNull();
  });
  it('never reads internal fields', () => {
    const v = parseCustomerInput({ ...BASE, status: 'active', notes: 'x', totalSpent: 1, birthMonthDay: 101, visitCount: 9 }, ENUMS, TODAY).values as any;
    for (const k of ['status', 'notes', 'totalSpent', 'birthMonthDay', 'visitCount']) expect(k in v).toBe(false);
  });
  it('reads only the four consent controls, as booleans', () => {
    const r = parseCustomerInput({ ...BASE, consents: { emailMarketingOptIn: true, smsTransactionalOptIn: 'yes', emailMarketingOptInAt: '2020-01-01' } }, ENUMS, TODAY);
    expect(r.consents).toEqual({ emailMarketingOptIn: true, smsTransactionalOptIn: false });
  });
});

describe('profileUpdates', () => {
  const existing = { firstName: 'Ada', lastName: 'L', email: 'ada@example.com', phone: '1', address: 'Old', referralSource: 'google', dateOfBirth: '1990-02-14T00:00:00.000Z', skinSensitivities: ['latex'] };
  it('changes only provided, different fields', () => {
    expect(profileUpdates(existing, { firstName: 'Ada', lastName: 'Lovelace' })).toEqual({ lastName: 'Lovelace' });
  });
  it('keeps the original referral source', () => expect(profileUpdates(existing, { referralSource: 'social_media' })).toEqual({}));
  it('fills an empty referral source', () => expect(profileUpdates({ ...existing, referralSource: null }, { referralSource: 'google' })).toEqual({ referralSource: 'google' }));
  it('supports intentional clears', () => expect(profileUpdates(existing, { address: null, skinSensitivities: [] })).toEqual({ address: null, skinSensitivities: [] }));
  it('treats the same date of birth as unchanged', () => expect(profileUpdates(existing, { dateOfBirth: '1990-02-14' })).toEqual({}));
});

describe('consentChanges', () => {
  it('records only differences, one channel and purpose at a time', () => {
    const events = consentChanges({ emailTransactionalOptIn: true }, { emailTransactionalOptIn: true, emailMarketingOptIn: true, smsTransactionalOptIn: false });
    expect(events).toEqual([{ key: 'emailMarketingOptIn', channel: 'email', purpose: 'marketing', action: 'granted' }]);
    expect(consentChanges({ smsMarketingOptIn: true }, { smsMarketingOptIn: false })[0]).toMatchObject({ action: 'withdrawn', channel: 'sms', purpose: 'marketing' });
  });
});

describe('onlineAvailability', () => {
  const none = new Set<string>();
  it('books priced services and promotions', () => {
    expect(onlineAvailability({ id: 1, serviceType: 'service', price: 45, durationMinutes: 30 }, none)).toBe('bookable');
    expect(onlineAvailability({ id: 1, serviceType: 'promotion', price: 100, durationMinutes: 60 }, none)).toBe('bookable');
  });
  it('never treats a missing price as zero', () => {
    expect(onlineAvailability({ id: 1, serviceType: 'service', price: null, durationMinutes: 30 }, none)).toBe('call');
    expect(onlineAvailability({ id: 1, serviceType: 'service', price: 0, durationMinutes: 30 }, none)).toBe('bookable');
  });
  it('books packages at their package price and hides membership services from ineligible customers', () => {
    expect(onlineAvailability({ id: 2, serviceType: 'package', price: null, packagePrice: '400.00', durationMinutes: 60 }, none)).toBe('bookable');
    expect(bookingPrice({ id: 2, serviceType: 'package', price: null, packagePrice: '400.00' })).toBe(400);
    expect(onlineAvailability({ id: 2, serviceType: 'package', price: null, packagePrice: null, durationMinutes: 60 }, none)).toBe('call');
    expect(bookingPrice({ id: 2, serviceType: 'service', price: null, packagePrice: '400.00' })).toBeNull();
    expect(onlineAvailability({ id: 3, serviceType: 'membership', price: null, durationMinutes: 30 }, none)).toBe('hidden');
    expect(onlineAvailability({ id: 3, serviceType: 'membership', price: null, durationMinutes: 30 }, new Set(['3']))).toBe('membership');
  });
  it('hides inactive services', () => expect(onlineAvailability({ id: 1, active: false, price: 1, durationMinutes: 1 }, none)).toBe('hidden'));
});

describe('display helpers', () => {
  it('shows first name and last initial', () => {
    expect(technicianName({ firstName: 'Grace', lastName: 'kim' })).toBe('Grace K.');
    expect(technicianName({ firstName: 'Marcus', lastName: null })).toBe('Marcus');
  });
  it('totals known prices and counts membership-included services separately', () => {
    expect(priceSummary([{ price: 45 }, { price: 19.99 }, { price: null, included: true }])).toEqual({ total: 64.99, includedCount: 1 });
  });
});

import { openSecret, sealSecret, totalCents } from '../core';
describe('online payment helpers', () => {
  it('seals and opens a token only with the same key', () => {
    const sealed = sealSecret('abc123', 'key1');
    expect(sealed).not.toContain('abc123');
    expect(openSecret(sealed, 'key1')).toBe('abc123');
    expect(openSecret(sealed, 'key2')).toBeNull();
    expect(openSecret('garbage', 'key1')).toBeNull();
  });
  it('totals prices in exact cents and refuses unpriced lines', () => {
    expect(totalCents([{ price: 75 }, { price: 0.1 }, { price: 0.2 }])).toBe(7530);
    expect(totalCents([{ price: 75 }, { price: null, included: true }])).toBe(7500);
    expect(totalCents([{ price: 75 }, { price: null }])).toBeNull();
  });
});
