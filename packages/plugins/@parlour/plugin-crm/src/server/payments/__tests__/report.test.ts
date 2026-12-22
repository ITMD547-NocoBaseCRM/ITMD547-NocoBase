import { describe, expect, it } from 'vitest';
import { ReportQueryError, filterRows, pageOf, parseReportQuery, toReportRow, totalsOf } from '../report';

const row = (over: any = {}) => toReportRow({ id: 1, paymentDate: '2026-12-10T15:00:00Z', amount: 50, status: 'paid', paymentMethod: 'cash', paymentProvider: null, customerId: 7, ...over }, over.name ?? 'Rachel Green');

describe('report query', () => {
  it('validates dates, the range and the page size; ignores unknown filter values', () => {
    const q = parseReportQuery({ from: '2026-12-01T06:00:00Z', to: '2027-01-01T06:00:00Z', status: 'paid', method: 'bitcoin', provider: 'stripe', kind: 'x', page: '2', pageSize: 500 });
    expect(q).toMatchObject({ status: 'paid', method: null, provider: 'stripe', kind: null, page: 2, pageSize: 100 });
    expect(() => parseReportQuery({ from: 'nope', to: '2027-01-01' })).toThrow(ReportQueryError);
    expect(() => parseReportQuery({ from: '2027-01-02', to: '2027-01-01' })).toThrow(/after the start/);
    expect(() => parseReportQuery({ from: '2025-01-01', to: '2027-01-01' })).toThrow(/at most/);
    expect(parseReportQuery({ from: '2026-12-01', to: '2026-12-02', pageSize: 5000 }, { maxPageSize: 5000 }).pageSize).toBe(5000);
  });
});

describe('report rows', () => {
  it('shows only the card brand and last four, and amounts in cents', () => {
    const r = row({ cardBrand: 'visa', cardLast4: '4242', paymentProvider: 'stripe', amount: 139, processingFee: 4.33 });
    expect(r).toMatchObject({ card: 'visa •••• 4242', provider: 'stripe', amountCents: 13900, feeCents: 433 });
    expect(JSON.stringify(r)).not.toMatch(/4242424242424242/);
  });

  it('filters by provider, kind and search (name, reference, card, ids, contact), newest first', () => {
    const rows = [
      row({ id: 1, paymentDate: '2026-12-01T10:00:00Z', transactionReference: 'SAMPLE-1001' }),
      row({ id: 2, paymentDate: '2026-12-05T10:00:00Z', paymentProvider: 'stripe', cardBrand: 'visa', cardLast4: '4242', name: 'Pay Test', paymentMethod: 'onlineCard' }),
      row({ id: 3, paymentDate: '2026-12-06T10:00:00Z', amount: -10, status: 'refunded', refundOfPaymentId: 2, paymentProvider: 'stripe', name: 'Pay Test' }),
    ];
    const base = { status: null, method: null, provider: null, kind: null, search: '' } as any;
    expect(filterRows(rows, base).map((r) => r.id)).toEqual(['3', '2', '1']);
    expect(filterRows(rows, { ...base, provider: 'manual' }).map((r) => r.id)).toEqual(['1']);
    expect(filterRows(rows, { ...base, kind: 'refunds' }).map((r) => r.id)).toEqual(['3']);
    expect(filterRows(rows, { ...base, kind: 'payments' }).map((r) => r.id)).toEqual(['2', '1']);
    expect(filterRows(rows, { ...base, search: 'pay t' }).map((r) => r.id)).toEqual(['3', '2']);
    expect(filterRows(rows, { ...base, search: 'sample-1001' }).map((r) => r.id)).toEqual(['1']);
    expect(filterRows(rows, { ...base, search: '4242' }).map((r) => r.id)).toEqual(['2']);
    expect(filterRows(rows, { ...base, search: 'someone@example.com' }, (r) => r.id === '1').map((r) => r.id)).toEqual(['1']);
  });

  it('totals count received and refunded money once; pending and failed rows are not money', () => {
    const rows = [row({ amount: 100, processingFee: 3.2 }), row({ id: 2, amount: 50 }), row({ id: 3, amount: -20, status: 'refunded' }), row({ id: 4, amount: 70, status: 'pending' }), row({ id: 5, amount: 30, status: 'failed' })];
    expect(totalsOf(rows)).toEqual({ receivedCents: 15000, refundedCents: 2000, netCents: 13000, feesCents: 320, payments: 2, refunds: 1, rows: 5 });
  });

  it('an older refunded payment (positive amount) counts as received and refunded, net zero, and is a refund', () => {
    const rows = [row({ id: 1, amount: 30, status: 'refunded' }), row({ id: 2, amount: 50 })];
    expect(totalsOf(rows)).toMatchObject({ receivedCents: 8000, refundedCents: 3000, netCents: 5000, payments: 2, refunds: 1 });
    const base = { status: null, method: null, provider: null, search: '' } as any;
    expect(filterRows(rows, { ...base, kind: 'refunds' }).map((r) => r.id)).toEqual(['1']);
    expect(filterRows(rows, { ...base, kind: 'payments' }).map((r) => r.id)).toEqual(['2']);
  });

  it('an older sample refund (paid, type refund, positive) is money returned, not received, and is listed as a refund', () => {
    const rows = [row({ id: 1, amount: 20, status: 'paid', paymentType: 'refund' }), row({ id: 2, amount: 50 })];
    expect(totalsOf(rows)).toMatchObject({ receivedCents: 5000, refundedCents: 2000, netCents: 3000, payments: 1, refunds: 1 });
    const base = { status: null, method: null, provider: null, search: '' } as any;
    expect(filterRows(rows, { ...base, kind: 'refunds' }).map((r) => r.id)).toEqual(['1']);
    expect(filterRows(rows, { ...base, kind: 'payments' }).map((r) => r.id)).toEqual(['2']);
  });

  it('pages and clamps the page number', () => {
    const p = pageOf([1, 2, 3, 4, 5], 9, 2);
    expect(p).toEqual({ rows: [5], page: 3, pages: 3, total: 5 });
  });
});
