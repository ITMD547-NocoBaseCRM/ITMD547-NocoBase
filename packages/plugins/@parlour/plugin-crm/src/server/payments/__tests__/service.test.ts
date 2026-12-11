import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@nocobase/database', () => ({ Op: { in: 'in', lt: 'lt' } }));
vi.mock('@nocobase/plugin-notification-manager', () => ({ default: class {} }));

import { PaymentService } from '../service';

// ---------------------------------------------------------------- in-memory database
type Row = Record<string, any>;
let tables: Record<string, Row[]>;
let nextId = 1;

const matches = (row: Row, filter: any = {}): boolean =>
  Object.entries(filter || {}).every(([k, cond]: [string, any]) => {
    const v = row[k];
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('$in' in cond) return cond.$in.map(String).includes(String(v)); // the database compares ids as values
      if ('in' in cond) return cond.in.includes(v);
      if ('$ne' in cond) return v !== cond.$ne && !(cond.$ne === null && v === undefined);
      if ('$gte' in cond || '$lt' in cond) {
        if (v == null) return false;
        const t = new Date(v).getTime();
        return (!('$gte' in cond) || t >= new Date(cond.$gte).getTime()) && (!('$lt' in cond) || t < new Date(cond.$lt).getTime());
      }
      if ('$notIn' in cond) return !cond.$notIn.includes(v);
      return false;
    }
    return String(v) === String(cond);
  });
const wrap = (r: Row | undefined) => (r ? { ...r, get: (k?: any) => (typeof k === 'string' ? r[k] : { ...r }) } : null);
const unique: Record<string, string[]> = { paymentWebhookEvents: ['eventKey'], paymentAttempts: ['idempotencyKey'], paymentRefunds: ['idempotencyKey'], payments: ['idempotencyKey'] };

function repo(name: string) {
  const t = () => (tables[name] ||= []);
  return {
    find: async ({ filter, limit }: any = {}) => t().filter((r) => matches(r, filter)).slice(0, limit ?? 1e9).map(wrap),
    findOne: async ({ filter, filterByTk }: any = {}) => wrap(t().find((r) => (filterByTk != null ? String(r.id) === String(filterByTk) : matches(r, filter)))),
    count: async ({ filter }: any = {}) => t().filter((r) => matches(r, filter)).length,
    create: async ({ values }: any) => {
      for (const k of unique[name] || []) if (values[k] != null && t().some((r) => r[k] === values[k])) throw Object.assign(new Error('dup'), { name: 'SequelizeUniqueConstraintError' });
      if (name === 'payments' && values.status === 'paid' && values.providerPaymentIntentId && t().some((r) => r.status === 'paid' && r.providerPaymentIntentId === values.providerPaymentIntentId)) {
        throw Object.assign(new Error('dup'), { name: 'SequelizeUniqueConstraintError' });
      }
      const row = { id: nextId++, createdAt: new Date(), ...values };
      t().push(row);
      return wrap(row);
    },
    update: async ({ filterByTk, values }: any) => {
      const r = t().find((x) => String(x.id) === String(filterByTk));
      if (r) Object.assign(r, values);
    },
  };
}
function model(name: string) {
  return {
    findOne: async ({ where }: any) => wrap((tables[name] || []).find((r) => matches(r, where))),
    update: async (values: any, { where }: any) => {
      const rows = (tables[name] || []).filter((r) => matches(r, where));
      rows.forEach((r) => Object.assign(r, values));
      return [rows.length];
    },
  };
}

// ---------------------------------------------------------------- fake Stripe
const stripe = {
  sessions: {} as Record<string, any>,
  verifyWebhook: vi.fn((raw: Buffer, sig: string) => {
    if (sig !== 'good') throw new Error('bad signature');
    return JSON.parse(raw.toString());
  }),
  retrieveCheckoutSession: vi.fn(async (id: string) => stripe.sessions[id]),
  expireCheckoutSession: vi.fn(async (id: string) => {
    if (stripe.sessions[id].status === 'open') stripe.sessions[id].status = 'expired';
  }),
  createCheckoutSession: vi.fn(),
  paymentDetails: vi.fn(async () => ({ chargeId: 'ch_1', receiptUrl: 'https://pay.stripe.com/receipts/x', feeCents: 59, cardBrand: 'visa', cardLast4: '4242' })),
  createRefund: vi.fn(async ({ amountCents }: any) => ({ id: `re_${amountCents}`, status: 'pending', amount: amountCents, paymentIntentId: 'pi_1', failureReason: null })),
  retrieveRefund: vi.fn(async (id: string) => ({ id, status: 'succeeded', amount: 0, paymentIntentId: 'pi_1', failureReason: null })),
};

function makeService() {
  const app: any = {
    db: { getRepository: repo, getModel: model, sequelize: { transaction: async () => ({ commit: async () => undefined, rollback: async () => undefined, LOCK: { UPDATE: 'UPDATE' } }) } },
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    pm: { get: () => null },
    emit: vi.fn(),
  };
  const svc = new PaymentService(app);
  (svc as any).config = { configured: true, mode: 'test', publicBaseUrl: 'http://localhost:13000', problems: [] };
  (svc as any).providerInstance = stripe;
  return { svc, app };
}

const deskCtx = (role: string) => ({ state: { currentUser: { id: 9, nickname: 'Desk' }, currentRoles: [role] } });

beforeEach(() => {
  nextId = 100;
  tables = {
    paymentSettings: [{ id: 1, onlinePaymentsEnabled: true }],
    appointments: [{ id: 1, status: 'scheduled', customerId: 7, staffId: 3, startTime: '2026-12-20T15:00:00Z', endTime: '2026-12-20T16:00:00Z' }],
    appointmentServices: [{ id: 1, appointmentId: 1, priceAtBooking: 75 }, { id: 2, appointmentId: 1, priceAtBooking: 45 }],
    onlineBookings: [{ id: 5, appointmentId: 1, status: 'awaiting_payment' }],
    paymentAttempts: [{ id: 10, status: 'open', amountCents: 3000, currency: 'usd', appointmentId: 1, customerId: 7, onlineBookingId: 5, holdsAppointment: true, providerCheckoutId: 'cs_1', expiresAt: new Date(Date.now() + 1e6), source: 'online_booking', purpose: 'appointment_deposit' }],
    payments: [], paymentRefunds: [], paymentWebhookEvents: [], paymentAuditEvents: [], rolesUsers: [],
  };
  stripe.sessions = { cs_1: { id: 'cs_1', status: 'complete', paymentStatus: 'paid', amountTotal: 3000, currency: 'usd', paymentIntentId: 'pi_1', livemode: false, metadata: { attemptId: '10' } } };
  vi.clearAllMocks();
});

const event = (id: string, type: string, object: any, livemode = false) => Buffer.from(JSON.stringify({ id, type, livemode, data: { object } }));

describe('webhooks', () => {
  it('rejects missing and invalid signatures', async () => {
    const { svc } = makeService();
    expect((await svc.handleWebhook(event('evt_1', 'checkout.session.completed', { id: 'cs_1' }), undefined)).status).toBe(400);
    expect((await svc.handleWebhook(event('evt_1', 'checkout.session.completed', { id: 'cs_1' }), 'bad')).status).toBe(400);
    expect(tables.payments).toHaveLength(0);
  });

  it('records a paid checkout once, even when the event and a second event type repeat', async () => {
    const { svc, app } = makeService();
    const body = event('evt_1', 'checkout.session.completed', { id: 'cs_1' });
    expect((await svc.handleWebhook(body, 'good')).status).toBe(200);
    expect((await svc.handleWebhook(body, 'good')).body.duplicate).toBe(true);
    await svc.handleWebhook(event('evt_2', 'checkout.session.async_payment_succeeded', { id: 'cs_1' }), 'good');
    expect(tables.payments).toHaveLength(1);
    expect(tables.payments[0]).toMatchObject({ amount: 30, status: 'paid', paymentMethod: 'onlineCard', paymentType: 'deposit', providerPaymentIntentId: 'pi_1' });
    expect(tables.paymentAttempts[0].status).toBe('succeeded');
    expect(tables.onlineBookings[0].status).toBe('booked');
    expect(tables.appointments[0].paymentStatus).toBe('partially_paid');
    expect(app.emit).toHaveBeenCalledWith('bw.payments.bookingPaid', expect.objectContaining({ onlineBookingId: 5 }));
  });

  it('ignores events from the other Stripe environment', async () => {
    const { svc } = makeService();
    const r = await svc.handleWebhook(event('evt_live', 'checkout.session.completed', { id: 'cs_1' }, true), 'good');
    expect(r.body.ignored).toBe(true);
    expect(tables.payments).toHaveLength(0);
  });

  it('does not record a payment whose amount differs from the attempt', async () => {
    const { svc } = makeService();
    stripe.sessions.cs_1.amountTotal = 2999;
    await svc.handleWebhook(event('evt_3', 'checkout.session.completed', { id: 'cs_1' }), 'good');
    expect(tables.payments).toHaveLength(0);
    expect(tables.paymentAttempts[0]).toMatchObject({ status: 'exception', exceptionReason: 'mismatch:amount' });
  });

  it('does not count a completed but unpaid (async) session', async () => {
    const { svc } = makeService();
    stripe.sessions.cs_1.paymentStatus = 'unpaid';
    await svc.handleWebhook(event('evt_4', 'checkout.session.completed', { id: 'cs_1' }), 'good');
    expect(tables.payments).toHaveLength(0);
    expect(tables.paymentAttempts[0].status).toBe('open');
  });

  it('marks failed processing as retryable (500) and processes the retry', async () => {
    const { svc } = makeService();
    stripe.retrieveCheckoutSession.mockRejectedValueOnce(new Error('network'));
    const body = event('evt_5', 'checkout.session.completed', { id: 'cs_1' });
    expect((await svc.handleWebhook(body, 'good')).status).toBe(500);
    expect(tables.paymentWebhookEvents[0].status).toBe('failed');
    expect((await svc.handleWebhook(body, 'good')).status).toBe(200);
    expect(tables.payments).toHaveLength(1);
  });
});

describe('holds', () => {
  it('releases an unpaid hold when the session expires, and a late expiry never undoes a payment', async () => {
    const { svc } = makeService();
    stripe.sessions.cs_1 = { ...stripe.sessions.cs_1, status: 'expired', paymentStatus: 'unpaid' };
    await svc.handleWebhook(event('evt_6', 'checkout.session.expired', { id: 'cs_1' }), 'good');
    expect(tables.appointments[0].status).toBe('cancelled');
    expect(tables.onlineBookings[0].status).toBe('payment_expired');
    expect(tables.paymentAttempts[0].status).toBe('expired');
  });

  it('keeps the booking when payment and expiry race (paid wins)', async () => {
    const { svc } = makeService();
    await svc.handleWebhook(event('evt_7', 'checkout.session.completed', { id: 'cs_1' }), 'good');
    await svc.handleWebhook(event('evt_8', 'checkout.session.expired', { id: 'cs_1' }), 'good');
    expect(tables.appointments[0].status).toBe('scheduled');
    expect(tables.paymentAttempts[0].status).toBe('succeeded');
  });

  it('flags a late payment whose slot was taken instead of double-booking', async () => {
    const { svc, app } = makeService();
    tables.appointments[0].status = 'cancelled'; // hold already released
    app.appointmentAvailability = { service: () => ({ lockStaff: async () => undefined, assertBookingSlot: async () => { throw new Error('taken'); } }) };
    await svc.handleWebhook(event('evt_9', 'checkout.session.completed', { id: 'cs_1' }), 'good');
    expect(tables.payments).toHaveLength(1); // the money is recorded
    expect(tables.appointments[0].status).toBe('cancelled'); // no double booking
    expect(tables.paymentAttempts[0]).toMatchObject({ status: 'exception', exceptionReason: 'slot_no_longer_available' });
    expect(tables.onlineBookings[0].status).toBe('payment_exception');
  });

  it('restores a late-paid hold when the slot is still free', async () => {
    const { svc, app } = makeService();
    tables.appointments[0].status = 'cancelled';
    app.appointmentAvailability = { service: () => ({ lockStaff: async () => undefined, assertBookingSlot: async () => ({}) }) };
    await svc.handleWebhook(event('evt_10', 'checkout.session.completed', { id: 'cs_1' }), 'good');
    expect(tables.appointments[0].status).toBe('scheduled');
    expect(tables.onlineBookings[0].status).toBe('booked');
  });
});

describe('studio payments', () => {
  it('records cash up to the outstanding balance, once per submission, only for desk roles', async () => {
    const { svc } = makeService();
    tables.paymentAttempts = [];
    const key = 'abcdefghijklmnop1';
    await expect(svc.recordManualPayment(deskCtx('staff'), { appointmentId: 1, amount: '20.00', confirmed: true, idempotencyKey: key })).rejects.toMatchObject({ status: 403 });
    await expect(svc.recordManualPayment(deskCtx('receptionist'), { appointmentId: 1, amount: '20.00', idempotencyKey: key })).rejects.toMatchObject({ code: 'confirm' });
    await expect(svc.recordManualPayment(deskCtx('receptionist'), { appointmentId: 1, amount: '120.01', confirmed: true, idempotencyKey: key })).rejects.toMatchObject({ code: 'amount' });
    const first = await svc.recordManualPayment(deskCtx('receptionist'), { appointmentId: 1, amount: '30.00', confirmed: true, idempotencyKey: key });
    const again = await svc.recordManualPayment(deskCtx('receptionist'), { appointmentId: 1, amount: '30.00', confirmed: true, idempotencyKey: key });
    expect(again.duplicate).toBe(true);
    expect(tables.payments).toHaveLength(1);
    expect(first.summary).toMatchObject({ paidCents: 3000, outstandingCents: 9000, paymentStatus: 'partially_paid' });
    const rest = await svc.recordManualPayment(deskCtx('receptionist'), { appointmentId: 1, amount: '90', confirmed: true, idempotencyKey: 'abcdefghijklmnop2' });
    expect(rest.summary).toMatchObject({ outstandingCents: 0, paymentStatus: 'paid' });
  });
});

describe('payments report', () => {
  const seed = () => {
    tables.customers = [{ id: 7, firstName: 'Pay', lastName: 'Test', email: 'pay@example.com', phone: '312-555-0188' }, { id: 8, firstName: 'Rachel', lastName: 'Green', email: 'r@example.com', phone: '312-555-0106' }];
    tables.payments.push(
      { id: 60, appointmentId: 1, customerId: 7, amount: 139, status: 'paid', paymentMethod: 'onlineCard', paymentProvider: 'stripe', cardBrand: 'visa', cardLast4: '4242', processingFee: 4.33, paymentDate: '2026-12-10T21:22:00Z' },
      { id: 61, appointmentId: 1, customerId: 7, amount: -10, status: 'refunded', paymentMethod: 'onlineCard', paymentProvider: 'stripe', refundOfPaymentId: 60, paymentDate: '2026-12-10T22:50:00Z' },
      { id: 62, appointmentId: 2, customerId: 8, amount: 65, status: 'paid', paymentMethod: 'cash', paymentDate: '2026-12-09T15:00:00Z' },
      { id: 63, appointmentId: 3, customerId: 8, amount: 40, status: 'paid', paymentMethod: 'cash', paymentDate: '2026-11-01T15:00:00Z' },
    );
    tables.paymentRefunds.push({ id: 70, paymentId: 60, appointmentId: 1, amountCents: 1000, status: 'succeeded', stillOwed: true, reason: 'test' }, { id: 71, paymentId: 62, appointmentId: 2, amountCents: 500, status: 'failed', failureReason: 'card_declined', createdAt: new Date() });
  };
  const range = { from: '2026-12-01T06:00:00Z', to: '2027-01-01T06:00:00Z' };

  it('is for Admin and Manager only', async () => {
    const { svc } = makeService();
    seed();
    await expect(svc.report(deskCtx('receptionist'), range)).rejects.toMatchObject({ status: 403 });
    await expect(svc.report(deskCtx('staff'), range)).rejects.toMatchObject({ status: 403 });
    await expect(svc.report(deskCtx('manager'), range)).resolves.toBeTruthy();
  });

  it('lists the range with totals, names, refundable amounts and attention items', async () => {
    const { svc } = makeService();
    seed();
    const r = await svc.report(deskCtx('admin'), range);
    expect(r.items.map((x: any) => x.id)).toEqual(['61', '60', '62']); // November row is outside the range
    expect(r.totals).toMatchObject({ receivedCents: 20400, refundedCents: 1000, netCents: 19400, feesCents: 433 });
    const stripeRow = r.items.find((x: any) => x.id === '60');
    expect(stripeRow).toMatchObject({ customerName: 'Pay Test', card: 'visa •••• 4242', refundableCents: 12900 });
    expect(r.items.find((x: any) => x.id === '62').refundableCents).toBe(6500); // a failed refund does not count
    expect(r.attention.map((a: any) => a.kind)).toEqual(['refund_failed']);
  });

  it('searches by customer name, email and phone, and rejects bad dates', async () => {
    const { svc } = makeService();
    seed();
    expect((await svc.report(deskCtx('admin'), { ...range, search: 'rachel' })).items.map((x: any) => x.id)).toEqual(['62']);
    expect((await svc.report(deskCtx('admin'), { ...range, search: 'pay@example.com' })).items.map((x: any) => x.id)).toEqual(['61', '60']);
    expect((await svc.report(deskCtx('admin'), { ...range, search: '555-0106' })).items.map((x: any) => x.id)).toEqual(['62']);
    await expect(svc.report(deskCtx('admin'), { from: 'x', to: 'y' })).rejects.toMatchObject({ status: 422, code: 'query' });
  });
});

describe('refunds', () => {
  const pay = () => tables.payments.push({ id: 50, appointmentId: 1, customerId: 7, amount: 120, status: 'paid', paymentProvider: 'stripe', providerPaymentIntentId: 'pi_1', currency: 'usd' });

  it('only Admin / Manager refund, with a reason, never more than what is left (pending counted)', async () => {
    const { svc } = makeService();
    pay();
    await expect(svc.refund(deskCtx('receptionist'), { paymentId: 50, amount: '10', reason: 'x', stillOwed: true, idempotencyKey: 'refundkey0000001a' })).rejects.toMatchObject({ status: 403 });
    await expect(svc.refund(deskCtx('manager'), { paymentId: 50, amount: '10', reason: '', stillOwed: true, idempotencyKey: 'refundkey0000001a' })).rejects.toMatchObject({ code: 'reason' });
    const r1 = await svc.refund(deskCtx('manager'), { paymentId: 50, amount: '100', reason: 'Service issue', stillOwed: true, idempotencyKey: 'refundkey0000001a' });
    expect(r1.status).toBe('pending'); // not succeeded until Stripe confirms
    expect(tables.payments.filter((p) => p.status === 'refunded')).toHaveLength(0);
    await expect(svc.refund(deskCtx('manager'), { paymentId: 50, amount: '20.01', reason: 'more', stillOwed: true, idempotencyKey: 'refundkey0000002a' })).rejects.toMatchObject({ code: 'amount' });
    const r2 = await svc.refund(deskCtx('admin'), { paymentId: 50, amount: '20', reason: 'more', stillOwed: true, idempotencyKey: 'refundkey0000002a' });
    expect(r2.status).toBe('pending');
  });

  it('writes the negative refund row once when Stripe confirms', async () => {
    const { svc } = makeService();
    pay();
    await svc.refund(deskCtx('admin'), { paymentId: 50, amount: '40', reason: 'Partial', stillOwed: true, idempotencyKey: 'refundkey0000003a' });
    const body = event('evt_r1', 'refund.updated', { id: 're_4000' });
    await svc.handleWebhook(body, 'good');
    await svc.handleWebhook(event('evt_r2', 'charge.refunded', { id: 'ch_1' }), 'good');
    const rows = tables.payments.filter((p) => p.status === 'refunded');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ amount: -40, paymentType: 'refund', refundOfPaymentId: 50 });
    expect(tables.appointments[0].paymentStatus).toBe('partially_refunded');
  });

  it('asks whether the refunded amount is still owed, and lowers the balance only when it is not', async () => {
    const { svc } = makeService();
    tables.payments.push({ id: 52, appointmentId: 1, customerId: 7, amount: 120, status: 'paid', paymentProvider: 'manual', currency: 'usd' });
    await expect(svc.refund(deskCtx('admin'), { paymentId: 52, amount: '20', reason: 'Goodwill', idempotencyKey: 'refundkey0000005a', confirmedManual: true })).rejects.toMatchObject({ code: 'still_owed' });
    await svc.refund(deskCtx('admin'), { paymentId: 52, amount: '20', reason: 'Goodwill', idempotencyKey: 'refundkey0000005a', confirmedManual: true, stillOwed: false });
    let s = (await svc.appointmentSummary(1)).summary;
    expect(s).toMatchObject({ netCents: 10000, waivedCents: 2000, outstandingCents: 0, paymentStatus: 'partially_refunded' });
    await svc.refund(deskCtx('admin'), { paymentId: 52, amount: '30', reason: 'Charged twice by mistake', idempotencyKey: 'refundkey0000006a', confirmedManual: true, stillOwed: true });
    s = (await svc.appointmentSummary(1)).summary;
    expect(s).toMatchObject({ netCents: 7000, waivedCents: 2000, outstandingCents: 3000 });
    expect(tables.paymentRefunds.map((r: any) => r.stillOwed)).toEqual([false, true]);
  });

  it('refunds cash manually (no Stripe call) after confirmation', async () => {
    const { svc } = makeService();
    tables.payments.push({ id: 51, appointmentId: 1, customerId: 7, amount: 30, status: 'paid', paymentProvider: 'manual', currency: 'usd' });
    await expect(svc.refund(deskCtx('admin'), { paymentId: 51, amount: '30', reason: 'Cancelled', stillOwed: true, idempotencyKey: 'refundkey0000004a' })).rejects.toMatchObject({ code: 'confirm' });
    const r = await svc.refund(deskCtx('admin'), { paymentId: 51, amount: '30', reason: 'Cancelled', stillOwed: true, idempotencyKey: 'refundkey0000004a', confirmedManual: true });
    expect(r.status).toBe('succeeded');
    expect(stripe.createRefund).not.toHaveBeenCalled();
  });
});
