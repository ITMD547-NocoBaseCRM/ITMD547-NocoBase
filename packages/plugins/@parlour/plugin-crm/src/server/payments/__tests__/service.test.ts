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
      if ('$eq' in cond) return cond.$eq === null ? v === null || v === undefined : String(v) === String(cond.$eq);
      return false;
    }
    return String(v) === String(cond);
  });
const wrap = (r: Row | undefined) => (r ? { ...r, get: (k?: any) => (typeof k === 'string' ? r[k] : { ...r }) } : null);
const unique: Record<string, string[]> = { paymentWebhookEvents: ['eventKey'], paymentAttempts: ['idempotencyKey'], paymentRefunds: ['idempotencyKey'], payments: ['idempotencyKey'], paymentDisputes: ['providerDisputeId'] }; // no unique index on customerMemberships here: the service itself must not duplicate

function repo(name: string) {
  const t = () => (tables[name] ||= []);
  return {
    find: async ({ filter, limit }: any = {}) => t().filter((r) => matches(r, filter)).slice(0, limit ?? 1e9).map(wrap),
    findOne: async ({ filter, filterByTk }: any = {}) => wrap(t().find((r) => (filterByTk != null ? String(r.id) === String(filterByTk) : matches(r, filter)))),
    count: async ({ filter }: any = {}) => t().filter((r) => matches(r, filter)).length,
    create: async ({ values }: any) => {
      for (const k of unique[name] || []) if (values[k] != null && t().some((r) => r[k] === values[k])) throw Object.assign(new Error('dup'), { name: 'SequelizeUniqueConstraintError' });
      if (name === 'payments' && values.paymentType === 'dispute' && t().some((r) => r.paymentType === 'dispute' && r.transactionReference === values.transactionReference)) {
        throw Object.assign(new Error('dup'), { name: 'SequelizeUniqueConstraintError' });
      }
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
  // memberships
  subs: {} as Record<string, any>,
  invoices: {} as Record<string, any>,
  ensureMonthlyPrice: vi.fn(async ({ planId, amountCents }: any) => ({ productId: `prod_${planId}`, priceId: `price_${planId}_${amountCents}` })),
  ensurePortalConfiguration: vi.fn(async () => 'bpc_1'),
  createPortalSession: vi.fn(async ({ customerId }: any) => `https://billing.stripe.com/p/session/test_${customerId}`),
  createSubscriptionCheckout: vi.fn(async (req: any) => ({ id: `cs_m_${req.metadata.attemptId}`, url: `https://checkout.stripe.com/c/pay/cs_m_${req.metadata.attemptId}`, expiresAt: null })),
  retrieveSubscription: vi.fn(async (id: string) => stripe.subs[id]),
  setCancelAtPeriodEnd: vi.fn(async (id: string, cancel: boolean) => ({ ...(stripe.subs[id] = { ...stripe.subs[id], cancelAtPeriodEnd: cancel }) })),
  retrieveInvoice: vi.fn(async (id: string) => stripe.invoices[id]),
  // payouts
  payouts: {} as Record<string, any>,
  lines: {} as Record<string, any[]>,
  listPayouts: vi.fn(async () => Object.values(stripe.payouts)),
  retrievePayout: vi.fn(async (id: string) => stripe.payouts[id]),
  payoutLines: vi.fn(async (id: string) => stripe.lines[id] || []),
  // card readers (a tiny simulation of Stripe Terminal)
  term: { locations: [] as any[], readers: {} as Record<string, any>, intents: {} as Record<string, any>, n: 0, offline: false },
  listLocations: vi.fn(async () => stripe.term.locations),
  createLocation: vi.fn(async (a: any) => {
    const l = { id: `tml_${++stripe.term.n}`, displayName: a.displayName, address: {} };
    stripe.term.locations.push(l);
    return l;
  }),
  listReaders: vi.fn(async () => Object.values(stripe.term.readers)),
  registerReader: vi.fn(async (i: any) => {
    const r = { id: `tmr_${++stripe.term.n}`, label: i.label, deviceType: 'simulated_wisepos_e', status: 'online', locationId: i.locationId, serialNumber: 'SIMULATOR', simulated: true, action: null };
    stripe.term.readers[r.id] = r;
    return r;
  }),
  retrieveReader: vi.fn(async (id: string) => stripe.term.readers[id]),
  createCardPresentIntent: vi.fn(async (i: any) => {
    const pi = { id: `pi_r${++stripe.term.n}`, status: 'requires_payment_method', amount: i.amountCents, amountReceived: 0, currency: i.currency, livemode: false, metadata: i.metadata, lastError: null };
    stripe.term.intents[pi.id] = pi;
    return { ...pi };
  }),
  retrieveIntent: vi.fn(async (id: string) => ({ ...stripe.term.intents[id] })),
  cancelIntent: vi.fn(async (id: string) => {
    const pi = stripe.term.intents[id];
    if (pi.status !== 'succeeded') pi.status = 'canceled';
    return { ...pi };
  }),
  processOnReader: vi.fn(async (readerId: string, piId: string) => {
    if (stripe.term.offline) throw new Error('reader offline');
    const r = stripe.term.readers[readerId];
    r.action = { type: 'process_payment_intent', status: 'in_progress', failureMessage: null, paymentIntentId: piId };
    return r;
  }),
  cancelReaderAction: vi.fn(async (readerId: string) => {
    const r = stripe.term.readers[readerId];
    r.action = null;
    return r;
  }),
  simulateCardTap: vi.fn(async (readerId: string, decline: boolean) => {
    const r = stripe.term.readers[readerId];
    const pi = stripe.term.intents[r.action.paymentIntentId];
    if (decline) {
      r.action = { ...r.action, status: 'failed', failureMessage: 'Your card was declined.' };
      pi.lastError = 'Your card was declined.';
    } else {
      r.action = { ...r.action, status: 'succeeded' };
      Object.assign(pi, { status: 'succeeded', amountReceived: pi.amount });
    }
    return r;
  }),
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

describe('add payment (Payments overview)', () => {
  const base = { customerId: 7, appointmentId: 1, type: 'service', method: 'card', amount: '40.00', confirmed: true };
  const seed = () => {
    tables.paymentAttempts = [];
    tables.customers = [{ id: 7, firstName: 'Pay', lastName: 'Test' }, { id: 8, firstName: 'Rachel', lastName: 'Green' }];
    tables.appointments.push({ id: 2, status: 'scheduled', customerId: 8 });
  };

  it('is for Admin and Manager, needs a confirmed amount, a customer, and an appointment of that customer for services', async () => {
    const { svc } = makeService();
    seed();
    const k = (n: number) => `addpaymentkey000${n}`;
    await expect(svc.recordPayment(deskCtx('receptionist'), { ...base, idempotencyKey: k(1) })).rejects.toMatchObject({ status: 403 });
    await expect(svc.recordPayment(deskCtx('staff'), { ...base, idempotencyKey: k(1) })).rejects.toMatchObject({ status: 403 });
    await expect(svc.recordPayment(deskCtx('admin'), { ...base, confirmed: false, idempotencyKey: k(1) })).rejects.toMatchObject({ code: 'confirm' });
    await expect(svc.recordPayment(deskCtx('admin'), { ...base, method: 'onlineCard', idempotencyKey: k(1) })).rejects.toMatchObject({ code: 'method' });
    await expect(svc.recordPayment(deskCtx('admin'), { ...base, type: 'membership', idempotencyKey: k(1) })).rejects.toMatchObject({ code: 'type' });
    await expect(svc.recordPayment(deskCtx('admin'), { ...base, customerId: 99, idempotencyKey: k(1) })).rejects.toMatchObject({ code: 'customer' });
    await expect(svc.recordPayment(deskCtx('admin'), { ...base, appointmentId: 2, idempotencyKey: k(1) })).rejects.toMatchObject({ code: 'appointment' });
    await expect(svc.recordPayment(deskCtx('admin'), { ...base, appointmentId: null, idempotencyKey: k(1) })).rejects.toMatchObject({ code: 'appointment' });
    await expect(svc.recordPayment(deskCtx('admin'), { ...base, amount: '120.01', idempotencyKey: k(1) })).rejects.toMatchObject({ code: 'amount' });
    await expect(svc.recordPayment(deskCtx('admin'), { ...base, method: 'other', idempotencyKey: k(1) })).rejects.toMatchObject({ code: 'reference' });
    await expect(svc.recordPayment(deskCtx('admin'), { ...base, paidAt: new Date(Date.now() + 86400000).toISOString(), idempotencyKey: k(1) })).rejects.toMatchObject({ code: 'date' });
    expect(tables.payments).toHaveLength(0);
  });

  it('records once per submission, with the chosen date, and updates the appointment status', async () => {
    const { svc } = makeService();
    seed();
    const paidAt = new Date(Date.now() - 3 * 86400000).toISOString();
    const first = await svc.recordPayment(deskCtx('manager'), { ...base, paidAt, reference: 'Terminal 0042', idempotencyKey: 'addpaymentkey0011' });
    const again = await svc.recordPayment(deskCtx('manager'), { ...base, paidAt, reference: 'Terminal 0042', idempotencyKey: 'addpaymentkey0011' });
    expect(again).toMatchObject({ paymentId: first.paymentId, duplicate: true });
    expect(tables.payments).toHaveLength(1);
    expect(tables.payments[0]).toMatchObject({ customerId: 7, appointmentId: 1, amount: 40, status: 'paid', paymentMethod: 'card', paymentType: 'service', paymentProvider: 'manual', transactionReference: 'Terminal 0042' });
    expect(new Date(tables.payments[0].paymentDate).toISOString()).toBe(paidAt);
    expect(tables.appointments[0].paymentStatus).toBe('partially_paid');
    expect(tables.paymentAuditEvents.some((e: any) => e.action === 'manual_payment_recorded' || e.event === 'manual_payment_recorded' || JSON.stringify(e).includes('manual_payment_recorded'))).toBe(true);
  });

  it('a tip can go with an appointment without paying down its balance; a tip needs no appointment', async () => {
    const { svc } = makeService();
    seed();
    await svc.recordPayment(deskCtx('admin'), { ...base, type: 'tip', method: 'cash', amount: '200.00', idempotencyKey: 'addpaymentkey0021' });
    const { summary } = await svc.appointmentSummary(1);
    expect(summary).toMatchObject({ paidCents: 0, outstandingCents: 12000 });
    await svc.recordPayment(deskCtx('admin'), { customerId: 8, type: 'tip', method: 'mobilePayment', amount: '5', confirmed: true, idempotencyKey: 'addpaymentkey0022' });
    expect(tables.payments.map((p: any) => p.appointmentId)).toEqual([1, null]);
  });

  it('lists a customer\'s appointments with what is still due', async () => {
    const { svc } = makeService();
    seed();
    const r = await svc.recordPaymentOptions(deskCtx('admin'), { customerId: 7 });
    expect(r.appointments).toEqual([expect.objectContaining({ id: '1', totalCents: 12000, outstandingCents: 12000 })]);
    await expect(svc.recordPaymentOptions(deskCtx('receptionist'), { customerId: 7 })).rejects.toMatchObject({ status: 403 });
  });
});

describe('card disputes', () => {
  const dispute = (status: string, extra: any = {}) => ({
    id: 'dp_1', object: 'dispute', charge: 'ch_9', payment_intent: 'pi_9', amount: 13900, currency: 'usd', reason: 'fraudulent', status,
    created: 1797000000, livemode: false, evidence_details: { due_by: 1797800000, has_evidence: false }, balance_transactions: [], ...extra,
  });
  const seed = () => {
    tables.customers = [{ id: 7, firstName: 'Pay', lastName: 'Test' }];
    tables.payments.push({ id: 90, appointmentId: 1, customerId: 7, amount: 139, status: 'paid', paymentType: 'service', paymentMethod: 'onlineCard', paymentProvider: 'stripe', providerChargeId: 'ch_9', providerPaymentIntentId: 'pi_9', processingFee: 4.33, paymentDate: '2026-12-10T21:22:00Z' });
  };

  it('stores a new dispute linked to the payment and tells Admin and Manager once', async () => {
    const { svc } = makeService();
    seed();
    const notify = vi.spyOn(svc, 'notifyFinance').mockResolvedValue(undefined as any);
    await svc.handleWebhook(event('evt_d1', 'charge.dispute.created', dispute('needs_response')), 'good');
    await svc.handleWebhook(event('evt_d2', 'charge.dispute.funds_withdrawn', dispute('needs_response', { balance_transactions: [{ amount: -13900, fee: 1500 }] })), 'good');
    expect(tables.paymentDisputes).toHaveLength(1);
    expect(tables.paymentDisputes[0]).toMatchObject({ providerDisputeId: 'dp_1', paymentId: 90, appointmentId: 1, customerId: 7, amountCents: 13900, status: 'needs_response', feeCents: 1500 });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][1]).toBe('Card payment disputed');
    expect(notify.mock.calls[0][2]).toMatch(/\$139\.00.*Fraudulent.*health information/);
    expect(tables.payments).toHaveLength(1); // an open dispute is not money yet
  });

  it('a lost dispute is recorded once as money returned under the disputed payment, with the dispute fee', async () => {
    const { svc } = makeService();
    seed();
    vi.spyOn(svc, 'notifyFinance').mockResolvedValue(undefined as any);
    await svc.handleWebhook(event('evt_d1', 'charge.dispute.created', dispute('needs_response')), 'good');
    const lost = dispute('lost', { balance_transactions: [{ amount: -13900, fee: 1500 }] });
    await svc.handleWebhook(event('evt_d3', 'charge.dispute.closed', lost), 'good');
    await svc.handleWebhook(event('evt_d4', 'charge.dispute.updated', lost), 'good');
    const rows = tables.payments.filter((p: any) => p.paymentType === 'dispute');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ amount: -139, status: 'refunded', refundOfPaymentId: 90, appointmentId: 1, customerId: 7, paymentProvider: 'stripe', transactionReference: 'dp_1', processingFee: 15 });
    expect(tables.paymentDisputes[0]).toMatchObject({ status: 'lost', disputePaymentId: rows[0].id });
    expect(tables.paymentDisputes[0].closedAt).toBeTruthy();
    expect(tables.payments.find((p: any) => p.id === 90)).toMatchObject({ amount: 139, status: 'paid' }); // the original is not changed
    tables.systemSettings = [{ id: 1, options: { bwBusinessHours: { timeZone: 'America/Chicago' } } }];
    const r = await svc.revenue(deskCtx('admin'), { start: '2026-12-01', end: '2026-12-31' });
    expect(r.totals).toMatchObject({ receivedCents: 13900, refundedCents: 13900, netCents: 0, feesCents: 433 + 1500 });
    expect(r.categories.find((c: any) => c.key === 'services')).toMatchObject({ refundedCents: 13900 });
  });

  it('a payment under an open or lost dispute cannot be refunded and shows the dispute; after a win it can again', async () => {
    const { svc } = makeService();
    seed();
    vi.spyOn(svc, 'notifyFinance').mockResolvedValue(undefined as any);
    await svc.handleWebhook(event('evt_r1', 'charge.dispute.created', dispute('needs_response')), 'good');
    const range = { from: '2026-12-01T06:00:00Z', to: '2027-01-01T06:00:00Z' };
    let row = (await svc.report(deskCtx('admin'), range)).items.find((x: any) => x.id === '90');
    expect(row).toMatchObject({ refundableCents: 0, dispute: { status: 'needs_response', label: 'Needs response', blocksRefund: true } });
    await expect(svc.refund(deskCtx('admin'), { paymentId: 90, amount: '10.00', reason: 'goodwill', stillOwed: false, idempotencyKey: 'disputedrefund0001' })).rejects.toMatchObject({ status: 409, code: 'disputed' });
    expect(stripe.createRefund).not.toHaveBeenCalled();
    await svc.handleWebhook(event('evt_r2', 'charge.dispute.closed', dispute('won')), 'good');
    row = (await svc.report(deskCtx('admin'), range)).items.find((x: any) => x.id === '90');
    expect(row).toMatchObject({ refundableCents: 13900, dispute: { status: 'won', blocksRefund: false } });
  });

  it('a dispute that arrives before its payment is linked once the payment is recorded, also when already lost', async () => {
    const { svc } = makeService();
    tables.customers = [{ id: 7, firstName: 'Pay', lastName: 'Test' }];
    vi.spyOn(svc, 'notifyFinance').mockResolvedValue(undefined as any);
    await svc.handleWebhook(event('evt_e1', 'charge.dispute.created', dispute('needs_response')), 'good');
    await svc.handleWebhook(event('evt_e2', 'charge.dispute.created', dispute('needs_response', { id: 'dp_2', charge: 'ch_8', payment_intent: 'pi_8' })), 'good');
    await svc.handleWebhook(event('evt_e3', 'charge.dispute.closed', dispute('lost', { id: 'dp_2', charge: 'ch_8', payment_intent: 'pi_8', balance_transactions: [{ fee: 1500 }] })), 'good');
    expect(tables.paymentDisputes.map((d: any) => d.paymentId ?? null)).toEqual([null, null]);
    const loss = tables.payments.find((p: any) => p.paymentType === 'dispute');
    expect(loss).toMatchObject({ amount: -139, refundOfPaymentId: null, customerId: null }); // the money left the bank either way
    seed(); // payment 90 (ch_9) arrives
    tables.payments.push({ id: 91, appointmentId: 1, customerId: 7, amount: 139, status: 'paid', paymentType: 'service', paymentProvider: 'stripe', providerChargeId: 'ch_8', paymentDate: '2026-12-10T21:30:00Z' });
    const list = await svc.listDisputes(deskCtx('admin'));
    expect(tables.paymentDisputes.map((d: any) => d.paymentId)).toEqual([90, 91]);
    expect(list.items.every((i: any) => i.customerName === 'Pay Test')).toBe(true);
    expect(loss).toMatchObject({ refundOfPaymentId: 91, customerId: 7, appointmentId: 1 });
    expect(tables.payments.filter((p: any) => p.paymentType === 'dispute')).toHaveLength(1);
  });

  it('a won dispute changes no money; the list is for Admin and Manager, open ones first with days left', async () => {
    const { svc } = makeService();
    seed();
    vi.spyOn(svc, 'notifyFinance').mockResolvedValue(undefined as any);
    await svc.handleWebhook(event('evt_w1', 'charge.dispute.created', dispute('needs_response', { id: 'dp_won' })), 'good');
    await svc.handleWebhook(event('evt_w2', 'charge.dispute.closed', dispute('won', { id: 'dp_won' })), 'good');
    await svc.handleWebhook(event('evt_o1', 'charge.dispute.created', dispute('needs_response', { id: 'dp_open', created: 1796000000, evidence_details: { due_by: Math.floor(Date.now() / 1000) + 3 * 86400 } })), 'good');
    expect(tables.payments.filter((p: any) => p.paymentType === 'dispute')).toHaveLength(0);
    await expect(svc.listDisputes(deskCtx('receptionist'))).rejects.toMatchObject({ status: 403 });
    await expect(svc.listDisputes(deskCtx('staff'))).rejects.toMatchObject({ status: 403 });
    const list = await svc.listDisputes(deskCtx('manager'));
    expect(list.items.map((i: any) => i.disputeId)).toEqual(['dp_open', 'dp_won']);
    expect(list.items[0]).toMatchObject({ open: true, needsResponse: true, daysLeft: 3, customerName: 'Pay Test', reasonLabel: 'Fraudulent', stripeUrl: 'https://dashboard.stripe.com/test/disputes/dp_open' });
    expect(list.items[1]).toMatchObject({ open: false, statusLabel: 'Won', disputePaymentId: null });
    expect(list).toMatchObject({ open: 1, needsResponse: 1 });
  });
});

describe('payout reconciliation', () => {
  const line = (id: string, type: string, amount: number, fee: number, sourceId: string | null, extra: any = {}) => ({ id, type, reportingCategory: null, amount, fee, net: amount - fee, currency: 'usd', sourceId, chargeId: null, created: 1797000000, description: null, ...extra });
  const seed = () => {
    tables.customers = [{ id: 7, firstName: 'Pay', lastName: 'Test' }];
    tables.payments.push(
      { id: 90, customerId: 7, amount: 139, status: 'paid', paymentType: 'service', paymentProvider: 'stripe', providerChargeId: 'ch_a' },
      { id: 91, customerId: 7, amount: -10, status: 'refunded', paymentType: 'refund', paymentProvider: 'stripe', providerRefundId: 're_a', refundOfPaymentId: 90 },
    );
    tables.paymentDisputes = [{ id: 5, providerDisputeId: 'du_a', status: 'needs_response', paymentId: 90 }];
    stripe.payouts = { po_1: { id: 'po_1', amount: 2785, currency: 'usd', status: 'paid', arrivalDate: 1797100000, created: 1797000000, automatic: true, method: 'standard', failureMessage: null, livemode: false } };
    stripe.lines = {
      po_1: [
        line('txn_1', 'charge', 13900, 433, 'ch_a'),
        line('txn_2', 'refund', -1000, 0, 're_a'),
        line('txn_3', 'adjustment', -1100, 1500, 'du_a'),
        line('txn_4', 'charge', 5000, 175, 'ch_unknown'),
        line('txn_5', 'stripe_fee', -200, 0, null),
        line('txn_6', 'payout', -2785, 0, 'po_1'),
      ],
    };
    // net: 13467 - 1000 - 2600 + 4825 - 200 = 14492 ... the payout amount is set to match below
    stripe.payouts.po_1.amount = 13467 - 1000 - 2600 + 4825 - 200;
  };

  it('stores a paid payout from its event, matches each line and flags money the CRM does not know about', async () => {
    const { svc } = makeService();
    seed();
    await svc.handleWebhook(event('evt_p1', 'payout.paid', { id: 'po_1', object: 'payout' }), 'good');
    expect(tables.paymentPayouts).toHaveLength(1);
    expect(tables.paymentPayouts[0]).toMatchObject({
      providerPayoutId: 'po_1', status: 'paid', itemized: true, lineCount: 5,
      paymentsCents: 18900, refundsCents: -1000, disputesCents: -1100, feesCents: 433 + 1500 + 175 + 200, otherCents: 0,
      linesNetCents: 13467 - 1000 - 2600 + 4825 - 200, unmatchedCount: 1,
    });
    const r = await svc.listPayouts(deskCtx('manager'), { from: '2026-12-01T06:00:00Z', to: '2027-01-01T06:00:00Z' });
    const p = r.items[0];
    expect(p).toMatchObject({ payoutId: 'po_1', balanced: true, unmatchedCount: 1, stripeUrl: 'https://dashboard.stripe.com/test/payouts/po_1' });
    expect(p.lines.map((l: any) => [l.kind, l.matched, l.customerName])).toEqual([
      ['payment', true, 'Pay Test'], ['refund', true, 'Pay Test'], ['dispute', true, null], ['payment', false, null], ['fee', null, null],
    ]);
    expect(tables.payments).toHaveLength(2); // reading payouts never writes payments
  });

  it('a payment recorded later is matched on the next sync; repeated events add no lines', async () => {
    const { svc } = makeService();
    seed();
    await svc.handleWebhook(event('evt_p1', 'payout.paid', { id: 'po_1' }), 'good');
    await svc.handleWebhook(event('evt_p2', 'payout.updated', { id: 'po_1' }), 'good');
    expect(tables.paymentPayoutLines).toHaveLength(6);
    tables.payments.push({ id: 92, customerId: 7, amount: 50, status: 'paid', paymentType: 'service', paymentProvider: 'stripe', providerChargeId: 'ch_unknown' });
    await expect(svc.syncPayouts(deskCtx('receptionist'))).rejects.toMatchObject({ status: 403 });
    expect(await svc.syncPayouts(deskCtx('admin'))).toEqual({ synced: 1 });
    expect(tables.paymentPayouts[0].unmatchedCount).toBe(0);
    expect(tables.paymentPayoutLines).toHaveLength(6);
  });

  it('a failed payout tells Admin and Manager; staff and receptionists cannot see payouts', async () => {
    const { svc } = makeService();
    seed();
    const notify = vi.spyOn(svc, 'notifyFinance').mockResolvedValue(undefined as any);
    stripe.payouts.po_1 = { ...stripe.payouts.po_1, status: 'failed', failureMessage: 'account_closed' };
    await svc.handleWebhook(event('evt_p3', 'payout.failed', { id: 'po_1' }), 'good');
    expect(notify).toHaveBeenCalledWith('payout:po_1:failed', 'Stripe payout failed', expect.stringMatching(/account_closed/));
    await expect(svc.listPayouts(deskCtx('staff'), { from: '2026-12-01T06:00:00Z', to: '2027-01-01T06:00:00Z' })).rejects.toMatchObject({ status: 403 });
    await expect(svc.listPayouts(deskCtx('receptionist'), { from: '2026-12-01T06:00:00Z', to: '2027-01-01T06:00:00Z' })).rejects.toMatchObject({ status: 403 });
  });
});

describe('card readers (Stripe Terminal)', () => {
  const seed = async (svc: any) => {
    stripe.term = { locations: [], readers: {}, intents: {}, n: 0, offline: false };
    tables.paymentAttempts = [];
    return svc.readers.addReader({ roles: ['admin'] }, { simulated: true, address: { displayName: 'Beauty Within', line1: '1 Main St', city: 'Chicago', state: 'IL', postalCode: '60616' } });
  };
  const key = (n: number) => `readerkey00000000${n}`;

  it('set up: Admin and Manager only; a simulated reader needs a location address the first time', async () => {
    const { svc } = makeService();
    stripe.term = { locations: [], readers: {}, intents: {}, n: 0, offline: false };
    await expect(svc.cardReader(deskCtx('receptionist'), 'addReader', { simulated: true })).rejects.toMatchObject({ status: 403 });
    await expect(svc.cardReader(deskCtx('admin'), 'addReader', { simulated: true })).rejects.toMatchObject({ code: 'address' });
    const r = await svc.cardReader(deskCtx('manager'), 'addReader', { simulated: true, address: { displayName: 'Beauty Within', line1: '1 Main St', city: 'Chicago', state: 'IL', postalCode: '60616' } });
    expect(r).toMatchObject({ simulated: true, label: 'Simulated reader' });
    expect(stripe.term.locations).toHaveLength(1);
    const list = await svc.cardReader(deskCtx('receptionist'), 'list', {});
    expect(list).toMatchObject({ testMode: true, readers: [expect.objectContaining({ id: r.id, status: 'online', busy: false })] });
    await expect(svc.cardReader(deskCtx('staff'), 'list', {})).rejects.toMatchObject({ status: 403 });
  });

  it('the desk charges the balance on the reader; an approved card is recorded once as a card payment', async () => {
    const { svc } = makeService();
    const reader = await seed(svc);
    await expect(svc.cardReader(deskCtx('staff'), 'charge', { appointmentId: 1, readerId: reader.id, idempotencyKey: key(1) })).rejects.toMatchObject({ status: 403 });
    await expect(svc.cardReader(deskCtx('receptionist'), 'charge', { appointmentId: 1, readerId: reader.id, amount: '120.01', idempotencyKey: key(1) })).rejects.toMatchObject({ code: 'amount' });
    const c = await svc.cardReader(deskCtx('receptionist'), 'charge', { appointmentId: 1, readerId: reader.id, idempotencyKey: key(1) });
    expect(c).toMatchObject({ amountCents: 12000, duplicate: false });
    expect(await svc.cardReader(deskCtx('receptionist'), 'charge', { appointmentId: 1, readerId: reader.id, idempotencyKey: key(1) })).toMatchObject({ attemptId: c.attemptId, duplicate: true });
    await expect(svc.cardReader(deskCtx('receptionist'), 'charge', { appointmentId: 1, readerId: reader.id, idempotencyKey: key(2) })).rejects.toMatchObject({ code: 'busy' });
    expect(await svc.cardReader(deskCtx('receptionist'), 'status', { attemptId: c.attemptId })).toMatchObject({ outcome: 'waiting' });
    await svc.cardReader(deskCtx('receptionist'), 'simulateTap', { attemptId: c.attemptId });
    const done = await svc.cardReader(deskCtx('receptionist'), 'status', { attemptId: c.attemptId });
    expect(done).toMatchObject({ outcome: 'succeeded' });
    // the webhook arrives too: still one payment
    const pi = Object.values(stripe.term.intents)[0] as any;
    await svc.handleWebhook(event('evt_pi1', 'payment_intent.succeeded', { id: pi.id, object: 'payment_intent', metadata: pi.metadata }), 'good');
    const paid = tables.payments.filter((p: any) => p.providerPaymentIntentId === pi.id);
    expect(paid).toHaveLength(1);
    expect(paid[0]).toMatchObject({ amount: 120, status: 'paid', paymentMethod: 'card', paymentProvider: 'stripe', paymentType: 'service', appointmentId: 1 });
    expect(tables.appointments[0].paymentStatus).toBe('paid');
    expect(tables.paymentAttempts[0]).toMatchObject({ status: 'succeeded', source: 'card_reader' });
  });

  it('a declined card records nothing and frees the reader; Cancel stops a waiting payment; an offline reader is reported', async () => {
    const { svc } = makeService();
    const reader = await seed(svc);
    const c = await svc.cardReader(deskCtx('receptionist'), 'charge', { appointmentId: 1, readerId: reader.id, amount: '50', idempotencyKey: key(3) });
    expect(c.amountCents).toBe(5000);
    await svc.cardReader(deskCtx('receptionist'), 'simulateTap', { attemptId: c.attemptId, decline: true });
    expect(await svc.cardReader(deskCtx('receptionist'), 'status', { attemptId: c.attemptId })).toMatchObject({ outcome: 'failed', message: 'Your card was declined.' });
    expect(tables.payments).toHaveLength(0);
    const again = await svc.cardReader(deskCtx('receptionist'), 'charge', { appointmentId: 1, readerId: reader.id, amount: '50', idempotencyKey: key(4) });
    expect(await svc.cardReader(deskCtx('receptionist'), 'cancel', { attemptId: again.attemptId })).toMatchObject({ outcome: 'cancelled' });
    expect((Object.values(stripe.term.intents) as any[]).map((pi) => pi.status)).toEqual(['canceled', 'canceled']);
    stripe.term.offline = true;
    await expect(svc.cardReader(deskCtx('receptionist'), 'charge', { appointmentId: 1, readerId: reader.id, idempotencyKey: key(5) })).rejects.toMatchObject({ code: 'reader', status: 502 });
    expect(tables.paymentAttempts.map((a: any) => a.status)).toEqual(['failed', 'cancelled', 'failed']);
    expect(tables.payments).toHaveLength(0);
  });

  it('counts as card at the desk in the revenue breakdown', async () => {
    const { methodOf } = await import('../revenue');
    expect(methodOf({ id: 1, amount: 1, paymentMethod: 'card', paymentProvider: 'stripe' })).toBe('card');
    expect(methodOf({ id: 1, amount: 1, paymentMethod: 'onlineCard', paymentProvider: 'stripe' })).toBe('online');
  });
});

describe('revenue breakdown', () => {
  const range = { start: '2026-12-01', end: '2026-12-31' };
  const seed = () => {
    tables.systemSettings = [{ id: 1, options: { bwBusinessHours: { timeZone: 'America/Chicago' } } }];
    tables.payments.push(
      { id: 80, appointmentId: 1, amount: 139, status: 'paid', paymentType: 'service', paymentMethod: 'onlineCard', paymentProvider: 'stripe', processingFee: 4.33, paymentDate: '2026-12-10T21:22:00Z' },
      { id: 81, appointmentId: 1, amount: -10, status: 'refunded', paymentType: 'refund', paymentMethod: 'onlineCard', paymentProvider: 'stripe', refundOfPaymentId: 80, paymentDate: '2026-12-10T22:50:00Z' },
      { id: 82, packagePurchaseId: 1, amount: 299, status: 'paid', paymentType: 'package', paymentMethod: 'onlineCard', paymentProvider: 'stripe', processingFee: null, paymentDate: '2026-12-11T15:05:00Z' },
      { id: 83, packagePurchaseId: 1, amount: -299, status: 'refunded', paymentType: 'refund', paymentMethod: 'onlineCard', paymentProvider: 'stripe', refundOfPaymentId: 82, paymentDate: '2026-12-11T15:07:00Z' },
      { id: 84, amount: 25, status: 'paid', paymentType: 'tip', paymentMethod: 'cash', paymentDate: '2026-12-02T05:30:00Z' }, // Dec 1 in Chicago
      { id: 85, amount: 70, status: 'pending', paymentType: 'service', paymentMethod: 'card', paymentDate: '2026-12-03T15:00:00Z' },
      { id: 86, amount: 40, status: 'paid', paymentType: 'service', paymentMethod: 'cash', paymentDate: '2026-11-20T15:00:00Z' },
    );
  };

  it('is for Admin and Manager only, and needs a valid range', async () => {
    const { svc } = makeService();
    seed();
    await expect(svc.revenue(deskCtx('receptionist'), range)).rejects.toMatchObject({ status: 403 });
    await expect(svc.revenue(deskCtx('staff'), range)).rejects.toMatchObject({ status: 403 });
    await expect(svc.revenue(deskCtx('manager'), range)).resolves.toBeTruthy();
    await expect(svc.revenue(deskCtx('admin'), { ...range, start: '2026-02-30' })).rejects.toMatchObject({ status: 422 });
    await expect(svc.revenue(deskCtx('admin'), { start: '2026-12-31', end: '2026-12-01' })).rejects.toMatchObject({ status: 422 });
    await expect(svc.revenue(deskCtx('admin'), { start: '2025-01-01', end: '2026-12-31' })).rejects.toMatchObject({ status: 422 });
  });

  it('splits net revenue by category and method; refunds go to the category of the payment they return', async () => {
    const { svc } = makeService();
    seed();
    const r = await svc.revenue(deskCtx('admin'), range);
    expect(r).toMatchObject({ start: '2026-12-01', end: '2026-12-31', timeZone: 'America/Chicago', currency: 'USD' });
    expect(r.totals).toMatchObject({ receivedCents: 46300, refundedCents: 30900, netCents: 15400, feesCents: 433, feesMissing: 1, netAfterFeesCents: 14967, payments: 3, refunds: 2 });
    const cat = Object.fromEntries(r.categories.map((c: any) => [c.key, c.netCents]));
    expect(cat).toEqual({ services: 12900, tips: 2500, memberships: 0, packages: 0, other: 0 });
    expect(r.categories.find((c: any) => c.key === 'packages')).toMatchObject({ receivedCents: 29900, refundedCents: 29900 });
    const met = Object.fromEntries(r.methods.map((m: any) => [m.key, m.netCents]));
    expect(met).toMatchObject({ online: 12900, cash: 2500, card: 0 });
    expect(r.grouping).toBe('day');
    expect(r.periods.map((p: any) => p.key)).toEqual(['2026-12-01', '2026-12-10', '2026-12-11']);
    expect(r.periods[2]).toMatchObject({ netCents: 0, byCategory: { packages: 0 } });
    expect(JSON.stringify(r)).not.toMatch(/customer|4242/i);
  });

  it('falls back to Chicago when no business time zone is set, and accepts presets', async () => {
    const { svc } = makeService();
    seed();
    tables.systemSettings = [];
    const r = await svc.revenue(deskCtx('admin'), { preset: 'thisYear' });
    expect(r.timeZone).toBe('America/Chicago');
    expect(r.start).toBe(`${r.today.slice(0, 4)}-01-01`);
    expect(r.end).toBe(r.today);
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

describe('memberships on Stripe Billing', () => {
  const PERIOD_START = 1797000000; // 2026-12-11
  const PERIOD_END = PERIOD_START + 31 * 86400;
  const seed = () => {
    tables.customers = [{ id: 7, firstName: 'Pay', lastName: 'Test', email: 'pay@example.com' }];
    tables.memberships = [{ id: 1, name: 'Silver Glow', monthlyPrice: 49, active: true }, { id: 2, name: 'Old plan', monthlyPrice: 20, active: false }];
    tables.customerMemberships = [];
  };
  const sub = (attemptId: string, over: any = {}) => ({ id: 'sub_1', status: 'active', cancelAtPeriodEnd: false, currentPeriodStart: PERIOD_START, currentPeriodEnd: PERIOD_END, customerId: 'cus_1', endedAt: null, priceId: 'price_1_4900', livemode: false, metadata: { attemptId, customerId: '7', membershipId: '1', purpose: 'membership_signup' }, ...over });

  it('customer portal: the desk gets a 7-day link for a Stripe-billed member; the link opens a portal session; only a hash is stored', async () => {
    const { svc } = makeService();
    seed();
    tables.memberships.push({ id: 3, name: 'Gold Radiance', monthlyPrice: 89, active: true });
    tables.customerMemberships = [
      { id: 31, customerId: 7, membershipId: 1, status: 'active', billingMode: 'stripe', providerCustomerId: 'cus_1', providerSubscriptionId: 'sub_1' },
      { id: 32, customerId: 7, membershipId: 1, status: 'active', billingMode: 'manual' },
    ];
    await expect(svc.memberships.portalLink(deskCtx('staff'), { customerMembershipId: 31 })).rejects.toMatchObject({ status: 403 });
    await expect(svc.memberships.portalLink(deskCtx('receptionist'), { customerMembershipId: 32 })).rejects.toMatchObject({ code: 'not_stripe' });
    const link = await svc.memberships.portalLink(deskCtx('receptionist'), { customerMembershipId: 31 });
    const token = new URL(link.url).searchParams.get('token')!;
    expect(link.url).toMatch(/\/api\/membership\/portal\?token=[A-Za-z0-9_-]{32}$/);
    expect(Math.round((Date.parse(link.expiresAt) - Date.now()) / 86400000)).toBe(7);
    expect(JSON.stringify(tables.customerMemberships)).not.toContain(token);
    expect(await svc.memberships.openPortal(token)).toEqual({ url: 'https://billing.stripe.com/p/session/test_cus_1' });
    expect(stripe.ensurePortalConfiguration).toHaveBeenLastCalledWith(expect.objectContaining({ plans: [{ productId: 'prod_1', priceId: 'price_1_4900' }, { productId: 'prod_3', priceId: 'price_3_8900' }] }));
    expect(stripe.createPortalSession).toHaveBeenLastCalledWith(expect.objectContaining({ customerId: 'cus_1', returnUrl: expect.stringMatching(/\/booking\/paid\?portal=1$/) }));
    // a new link replaces the old one; expired and invalid links are refused
    const newer = new URL((await svc.memberships.portalLink(deskCtx('manager'), { customerMembershipId: 31 })).url).searchParams.get('token')!;
    expect((await svc.memberships.openPortal(token)).error).toMatch(/replaced/);
    tables.customerMemberships[0].portalTokenExpiresAt = new Date(Date.now() - 1000);
    expect((await svc.memberships.openPortal(newer)).error).toMatch(/expired/);
    expect((await svc.memberships.openPortal('x')).error).toMatch(/not valid/);
  });

  it('a plan switched in the portal is followed in the CRM', async () => {
    const { svc } = makeService();
    seed();
    tables.memberships.push({ id: 3, name: 'Gold Radiance', monthlyPrice: 89, active: true, providerPriceId: 'price_3_8900' });
    tables.customerMemberships = [{ id: 31, customerId: 7, membershipId: 1, status: 'active', billingMode: 'stripe', providerCustomerId: 'cus_1', providerSubscriptionId: 'sub_1' }];
    stripe.subs.sub_1 = sub('1', { priceId: 'price_3_8900' });
    await svc.handleWebhook(event('evt_sw1', 'customer.subscription.updated', { id: 'sub_1' }), 'good');
    expect(tables.customerMemberships[0]).toMatchObject({ membershipId: 3, status: 'active' });
  });

  it('desk creates a Stripe link for an active plan; Staff cannot; inactive plans and double billing are refused', async () => {
    const { svc } = makeService();
    seed();
    await expect(svc.memberships.createLink(deskCtx('staff'), { customerId: 7, membershipId: 1 })).rejects.toMatchObject({ status: 403 });
    await expect(svc.memberships.createLink(deskCtx('receptionist'), { customerId: 7, membershipId: 2 })).rejects.toMatchObject({ code: 'plan' });
    const r = await svc.memberships.createLink(deskCtx('receptionist'), { customerId: 7, membershipId: 1 });
    expect(r).toMatchObject({ plan: 'Silver Glow', amountCents: 4900, firstChargeOn: null });
    expect(r.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect(tables.memberships[0]).toMatchObject({ providerProductId: 'prod_1', providerPriceId: 'price_1_4900' });
    const attempt = tables.paymentAttempts.find((a: any) => a.purpose === 'membership_signup');
    expect(attempt).toMatchObject({ status: 'open', amountCents: 4900, customerId: 7, membershipPlanId: 1, holdsAppointment: false });
    expect(stripe.createSubscriptionCheckout.mock.calls[0][0]).toMatchObject({ priceId: 'price_1_4900', customerEmail: 'pay@example.com', trialEnd: null });
    tables.customerMemberships.push({ id: 30, customerId: 7, membershipId: 1, status: 'active', billingMode: 'stripe', providerSubscriptionId: 'sub_x' });
    await expect(svc.memberships.createLink(deskCtx('receptionist'), { customerId: 7, membershipId: 1 })).rejects.toMatchObject({ code: 'already_billed' });
  });

  it('a manual member switching is charged first on their paid-through date (no double charge)', async () => {
    const { svc } = makeService();
    seed();
    const renewal = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
    tables.customerMemberships.push({ id: 31, customerId: 7, membershipId: 1, status: 'active', billingMode: null, renewalDate: renewal });
    const r = await svc.memberships.createLink(deskCtx('manager'), { customerId: 7, membershipId: 1 });
    expect(r.firstChargeOn).toBe(renewal);
    const req = stripe.createSubscriptionCheckout.mock.calls[0][0];
    expect(req.trialEnd.toISOString().slice(0, 10)).toBe(renewal);
    expect(req.metadata.convertsMembershipId).toBe('31');
  });

  it('a membership link paid while Stripe messages were missed is picked up by the regular check, with its first month', async () => {
    const { svc } = makeService();
    seed();
    tables.customerMemberships.push({ id: 31, customerId: 7, membershipId: 1, status: 'active', billingMode: null, renewalDate: '2026-12-01', notes: 'Sample' });
    const link = await svc.memberships.createLink(deskCtx('receptionist'), { customerId: 7, membershipId: 1 });
    const attempt = tables.paymentAttempts.find((a: any) => String(a.id) === link.attemptId);
    stripe.subs.sub_1 = { ...sub(link.attemptId), latestInvoiceId: 'in_1' };
    stripe.sessions[attempt.providerCheckoutId] = { id: attempt.providerCheckoutId, status: 'complete', paymentStatus: 'paid', mode: 'subscription', subscriptionId: 'sub_1', livemode: false, metadata: { attemptId: link.attemptId, purpose: 'membership_signup' } };
    stripe.invoices.in_1 = { id: 'in_1', status: 'paid', amountPaid: 4900, amountDue: 4900, currency: 'usd', subscriptionId: 'sub_1', paymentIntentId: 'pi_m1', billingReason: 'subscription_create', attemptCount: 1, nextPaymentAttempt: null, periodStart: PERIOD_START, periodEnd: PERIOD_END, livemode: false };
    await svc.sweep();
    expect(tables.customerMemberships[0].billingMode).not.toBe('stripe'); // not checked yet: the link is under 2 minutes old
    attempt.createdAt = new Date(Date.now() - 3 * 60_000);
    await svc.sweep();
    expect(tables.customerMemberships).toHaveLength(1);
    expect(tables.customerMemberships[0]).toMatchObject({ id: 31, billingMode: 'stripe', providerSubscriptionId: 'sub_1' });
    expect(tables.payments.filter((p: any) => p.paymentType === 'membership')).toHaveLength(1);
    // the late webhooks change nothing
    await svc.handleWebhook(event('evt_late1', 'checkout.session.completed', { id: attempt.providerCheckoutId }), 'good');
    await svc.handleWebhook(event('evt_late2', 'invoice.paid', { id: 'in_1' }), 'good');
    expect(tables.payments.filter((p: any) => p.paymentType === 'membership')).toHaveLength(1);
    // checked at most every 5 minutes
    const calls = stripe.retrieveCheckoutSession.mock.calls.length;
    await svc.sweep();
    expect(stripe.retrieveCheckoutSession.mock.calls.length).toBe(calls);
  });

  it('checkout completion creates the membership once; invoice.paid records one payment; same plan switch converts in place', async () => {
    const { svc } = makeService();
    seed();
    tables.customerMemberships.push({ id: 31, customerId: 7, membershipId: 1, status: 'active', billingMode: null, renewalDate: '2026-12-01', notes: 'Sample' });
    const link = await svc.memberships.createLink(deskCtx('receptionist'), { customerId: 7, membershipId: 1 });
    stripe.subs.sub_1 = sub(link.attemptId);
    stripe.sessions[`cs_m_${link.attemptId}`] = { id: `cs_m_${link.attemptId}`, status: 'complete', paymentStatus: 'paid', mode: 'subscription', subscriptionId: 'sub_1', livemode: false, metadata: { attemptId: link.attemptId, purpose: 'membership_signup' } };
    await svc.handleWebhook(event('evt_m1', 'checkout.session.completed', { id: `cs_m_${link.attemptId}` }), 'good');
    await svc.handleWebhook(event('evt_m1b', 'customer.subscription.created', { id: 'sub_1' }), 'good');
    expect(tables.customerMemberships).toHaveLength(1); // converted, not duplicated
    expect(tables.customerMemberships[0]).toMatchObject({ id: 31, status: 'active', billingMode: 'stripe', providerSubscriptionId: 'sub_1', renewalDate: '2027-01-11', cancelAtPeriodEnd: false });
    expect(tables.paymentAttempts.find((a: any) => String(a.id) === link.attemptId).status).toBe('succeeded');

    stripe.invoices.in_1 = { id: 'in_1', status: 'paid', amountPaid: 4900, amountDue: 4900, currency: 'usd', subscriptionId: 'sub_1', paymentIntentId: 'pi_m1', billingReason: 'subscription_create', attemptCount: 1, nextPaymentAttempt: null, periodStart: PERIOD_START, periodEnd: PERIOD_END, livemode: false };
    await svc.handleWebhook(event('evt_m2', 'invoice.paid', { id: 'in_1' }), 'good');
    await svc.handleWebhook(event('evt_m3', 'invoice.paid', { id: 'in_1' }), 'good'); // a second delivery of the same invoice
    const rows = tables.payments.filter((p: any) => p.paymentType === 'membership');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ amount: 49, status: 'paid', paymentMethod: 'onlineCard', paymentProvider: 'stripe', customerId: 7, customerMembershipId: 31, providerPaymentIntentId: 'pi_m1', appointmentId: null });
    expect(rows[0].notes).toMatch(/^Membership: Silver Glow/);
  });

  it('a failed charge pauses the membership and notifies; a later paid retry makes it active; deletion cancels it', async () => {
    const { svc } = makeService();
    seed();
    const link = await svc.memberships.createLink(deskCtx('receptionist'), { customerId: 7, membershipId: 1 });
    stripe.subs.sub_1 = sub(link.attemptId);
    await svc.memberships.ensureMembership('sub_1');
    const notify = vi.spyOn(svc, 'notifyFinance').mockResolvedValue(undefined as any);
    stripe.subs.sub_1 = sub(link.attemptId, { status: 'past_due' });
    stripe.invoices.in_2 = { id: 'in_2', status: 'open', amountPaid: 0, amountDue: 4900, currency: 'usd', subscriptionId: 'sub_1', paymentIntentId: 'pi_m2', billingReason: 'subscription_cycle', attemptCount: 1, nextPaymentAttempt: PERIOD_END + 3 * 86400, periodStart: PERIOD_START, periodEnd: PERIOD_END, livemode: false };
    await svc.handleWebhook(event('evt_f1', 'invoice.payment_failed', { id: 'in_2' }), 'good');
    let m = tables.customerMemberships[0];
    expect(m.status).toBe('paused');
    expect(m.lastPaymentFailedAt).toBeInstanceOf(Date);
    expect(notify.mock.calls[0][1]).toBe('Membership payment failed');
    expect(notify.mock.calls[0][2]).toMatch(/\$49\.00 failed/);

    stripe.subs.sub_1 = sub(link.attemptId, { status: 'active' });
    stripe.invoices.in_2 = { ...stripe.invoices.in_2, status: 'paid', amountPaid: 4900 };
    await svc.handleWebhook(event('evt_f2', 'invoice.paid', { id: 'in_2' }), 'good');
    m = tables.customerMemberships[0];
    expect(m).toMatchObject({ status: 'active', lastPaymentFailedAt: null });

    stripe.subs.sub_1 = sub(link.attemptId, { status: 'canceled', endedAt: PERIOD_END });
    await svc.handleWebhook(event('evt_f3', 'customer.subscription.deleted', { id: 'sub_1' }), 'good');
    m = tables.customerMemberships[0];
    expect(m).toMatchObject({ status: 'cancelled', endDate: '2027-01-11', renewalDate: null });
  });

  it('cancelling stops at the end of the paid month and can be undone; manual memberships are not touched', async () => {
    const { svc } = makeService();
    seed();
    const link = await svc.memberships.createLink(deskCtx('receptionist'), { customerId: 7, membershipId: 1 });
    stripe.subs.sub_1 = sub(link.attemptId);
    const m = await svc.memberships.ensureMembership('sub_1');
    const c = await svc.memberships.setCancel(deskCtx('receptionist'), { customerMembershipId: m.id }, true);
    expect(c).toMatchObject({ cancelAtPeriodEnd: true, endsOn: '2027-01-11' });
    expect(stripe.setCancelAtPeriodEnd).toHaveBeenCalledWith('sub_1', true);
    expect(tables.customerMemberships[0]).toMatchObject({ status: 'active', cancelAtPeriodEnd: true });
    const u = await svc.memberships.setCancel(deskCtx('manager'), { customerMembershipId: m.id }, false);
    expect(u.cancelAtPeriodEnd).toBe(false);
    tables.customerMemberships.push({ id: 40, customerId: 7, membershipId: 1, status: 'active', billingMode: 'manual' });
    await expect(svc.memberships.setCancel(deskCtx('manager'), { customerMembershipId: 40 }, true)).rejects.toMatchObject({ code: 'manual' });
    await expect(svc.memberships.setCancel(deskCtx('staff'), { customerMembershipId: m.id }, true)).rejects.toMatchObject({ status: 403 });
  });

  it('simultaneous Stripe events for one new subscription create one membership and one payment', async () => {
    const { svc } = makeService();
    seed();
    const link = await svc.memberships.createLink(deskCtx('receptionist'), { customerId: 7, membershipId: 1 });
    stripe.subs.sub_1 = sub(link.attemptId);
    stripe.sessions[`cs_m_${link.attemptId}`] = { id: `cs_m_${link.attemptId}`, status: 'complete', paymentStatus: 'paid', mode: 'subscription', subscriptionId: 'sub_1', livemode: false, metadata: { attemptId: link.attemptId, purpose: 'membership_signup' } };
    stripe.invoices.in_1 = { id: 'in_1', status: 'paid', amountPaid: 4900, amountDue: 4900, currency: 'usd', subscriptionId: 'sub_1', paymentIntentId: 'pi_m1', billingReason: 'subscription_create', attemptCount: 1, nextPaymentAttempt: null, periodStart: PERIOD_START, periodEnd: PERIOD_END, livemode: false };
    // Slow Stripe reads so the three handlers overlap, as they do live.
    const slow = (fn: any) => async (...a: any[]) => { await new Promise((r) => setTimeout(r, 5)); return fn(...a); };
    stripe.retrieveSubscription.mockImplementation(slow(async (id: string) => stripe.subs[id]));
    await Promise.all([
      svc.handleWebhook(event('evt_c1', 'checkout.session.completed', { id: `cs_m_${link.attemptId}` }), 'good'),
      svc.handleWebhook(event('evt_c2', 'customer.subscription.created', { id: 'sub_1' }), 'good'),
      svc.handleWebhook(event('evt_c3', 'invoice.paid', { id: 'in_1' }), 'good'),
      svc.handleWebhook(event('evt_c4', 'customer.subscription.updated', { id: 'sub_1' }), 'good'),
    ]);
    stripe.retrieveSubscription.mockImplementation(async (id: string) => stripe.subs[id]);
    expect(tables.customerMemberships).toHaveLength(1);
    expect(tables.payments.filter((p: any) => p.paymentType === 'membership')).toHaveLength(1);
  });

  it('subscriptions not created by the CRM are ignored (no membership, no payment)', async () => {
    const { svc } = makeService();
    seed();
    stripe.subs.sub_9 = { ...sub('x'), id: 'sub_9', metadata: {} };
    stripe.invoices.in_9 = { id: 'in_9', status: 'paid', amountPaid: 1000, amountDue: 1000, currency: 'usd', subscriptionId: 'sub_9', paymentIntentId: 'pi_9', billingReason: 'subscription_cycle', attemptCount: 1, nextPaymentAttempt: null, periodStart: null, periodEnd: null, livemode: false };
    await svc.handleWebhook(event('evt_x', 'invoice.paid', { id: 'in_9' }), 'good');
    expect(tables.customerMemberships).toHaveLength(0);
    expect(tables.payments).toHaveLength(0);
  });
});

describe('package credits', () => {
  const PKG = 900, FACIAL = 21, WAX = 22;
  const seed = () => {
    tables.customers = [{ id: 7, firstName: 'Pay', lastName: 'Test', email: 'pay@example.com' }];
    tables.services = [
      { id: PKG, name: 'Facial package of 3', serviceType: 'package', packagePrice: '240.00', packageSessions: 3, active: true, packageCreditServiceIds: null, packageValidityMonths: null },
      { id: FACIAL, name: 'Facial', serviceType: 'service', price: 75, active: true },
      { id: WAX, name: 'Wax', serviceType: 'service', price: 45, active: true },
    ];
    tables.appointmentServices = [{ id: 1, appointmentId: 1, serviceId: FACIAL, priceAtBooking: 75 }, { id: 2, appointmentId: 1, serviceId: WAX, priceAtBooking: 45 }];
    tables.packagePurchases = [];
    tables.packageCreditUses = [];
    tables.paymentAttempts = [];
  };
  const setup = async (svc: any, months: any = 12) => svc.packages.adminUpdate(deskCtx('manager'), { packageId: PKG, creditServiceIds: [String(FACIAL)], validityMonths: months });
  const sellCash = (svc: any, key = 'pkgcashkey000001') => svc.packages.sell(deskCtx('receptionist'), { customerId: 7, packageId: PKG, method: 'cash', confirmed: true, idempotencyKey: key });

  it('Admin / Manager set which services a package covers and its validity; it cannot be sold before', async () => {
    const { svc } = makeService();
    seed();
    await expect(svc.packages.adminList(deskCtx('receptionist'))).rejects.toMatchObject({ status: 403 });
    await expect(sellCash(svc)).rejects.toMatchObject({ code: 'package' });
    await expect(svc.packages.adminUpdate(deskCtx('admin'), { packageId: PKG, creditServiceIds: [], validityMonths: 12 })).rejects.toMatchObject({ code: 'services' });
    await expect(svc.packages.adminUpdate(deskCtx('admin'), { packageId: PKG, creditServiceIds: [String(PKG)] })).rejects.toMatchObject({ code: 'services' });
    await expect(svc.packages.adminUpdate(deskCtx('admin'), { packageId: PKG, creditServiceIds: [String(FACIAL)], validityMonths: 0 })).rejects.toMatchObject({ code: 'validity' });
    const list = await setup(svc);
    expect(list.packages[0]).toMatchObject({ name: 'Facial package of 3', priceCents: 24000, sessions: 3, validityMonths: 12, creditServices: ['Facial'], sellable: true });
  });

  it('a cash sale needs confirmation, records the payment once and adds the credits with their expiry', async () => {
    const { svc } = makeService();
    seed();
    await setup(svc);
    await expect(svc.packages.sell(deskCtx('receptionist'), { customerId: 7, packageId: PKG, method: 'cash', idempotencyKey: 'pkgcashkey000001' })).rejects.toMatchObject({ code: 'confirm' });
    await expect(svc.packages.sell(deskCtx('staff'), { customerId: 7, packageId: PKG, method: 'cash', confirmed: true, idempotencyKey: 'pkgcashkey000001' })).rejects.toMatchObject({ status: 403 });
    const r = await sellCash(svc);
    const again = await sellCash(svc);
    expect(again.duplicate).toBe(true);
    const pays = tables.payments.filter((p: any) => p.paymentType === 'package');
    expect(pays).toHaveLength(1);
    expect(pays[0]).toMatchObject({ amount: 240, status: 'paid', paymentMethod: 'cash', customerId: 7, appointmentId: null });
    const sum = await svc.packages.customerSummary(deskCtx('receptionist'), 7);
    expect(sum.purchases[0]).toMatchObject({ id: r.purchaseId, state: 'active', sessions: 3, remaining: 3 });
    const months = (new Date(sum.purchases[0].expiresAt).getTime() - Date.now()) / (30.4 * 86400000);
    expect(Math.round(months)).toBe(12);
  });

  it('a credit covers its service line once; the appointment owes the rest; giving it back needs a reason', async () => {
    const { svc } = makeService();
    seed();
    await setup(svc);
    const { purchaseId } = await sellCash(svc);
    let desk = await svc.deskSummary(deskCtx('receptionist'), 1);
    expect(desk.credits.find((c: any) => c.lineId === '1').options[0]).toMatchObject({ purchaseId, remaining: 3 });
    expect(desk.credits.find((c: any) => c.lineId === '2').options).toEqual([]); // wax is not covered
    await expect(svc.packages.useCredit(deskCtx('receptionist'), { appointmentId: 1, lineId: 2, purchaseId })).rejects.toMatchObject({ code: 'package' });
    const used = await svc.packages.useCredit(deskCtx('receptionist'), { appointmentId: 1, lineId: 1, purchaseId });
    expect(used.remaining).toBe(2);
    expect((await svc.packages.useCredit(deskCtx('receptionist'), { appointmentId: 1, lineId: 1, purchaseId })).duplicate).toBe(true);
    desk = await svc.deskSummary(deskCtx('receptionist'), 1);
    expect(desk).toMatchObject({ totalCents: 12000, coveredCents: 7500, outstandingCents: 4500 });
    expect(desk.credits.find((c: any) => c.lineId === '1').covered).toMatchObject({ useId: used.useId });
    await expect(svc.packages.returnCredit(deskCtx('receptionist'), { useId: used.useId })).rejects.toMatchObject({ code: 'reason' });
    await svc.packages.returnCredit(deskCtx('receptionist'), { useId: used.useId, reason: 'No-show: not charged' });
    desk = await svc.deskSummary(deskCtx('receptionist'), 1);
    expect(desk).toMatchObject({ coveredCents: 0, outstandingCents: 12000 });
    expect((await svc.packages.customerSummary(deskCtx('receptionist'), 7)).purchases[0].remaining).toBe(3);
  });

  it('a fully covered appointment is paid; cancelling it gives the credit back', async () => {
    const { svc } = makeService();
    seed();
    tables.appointmentServices = [{ id: 1, appointmentId: 1, serviceId: FACIAL, priceAtBooking: 75 }];
    await setup(svc);
    const { purchaseId } = await sellCash(svc);
    await svc.packages.useCredit(deskCtx('receptionist'), { appointmentId: 1, lineId: 1, purchaseId });
    expect((await svc.appointmentSummary(1)).summary).toMatchObject({ outstandingCents: 0, paymentStatus: 'paid' });
    await svc.onAppointmentCancelled(1, 'staff');
    expect(tables.packageCreditUses[0]).toMatchObject({ status: 'returned', returnReason: 'Appointment cancelled' });
  });

  it('credits run out, expire, and are removed when the package payment is refunded (no still-owed question)', async () => {
    const { svc } = makeService();
    seed();
    await setup(svc, null);
    const { purchaseId } = await sellCash(svc);
    tables.packagePurchases[0].sessionsTotal = 1;
    await svc.packages.useCredit(deskCtx('receptionist'), { appointmentId: 1, lineId: 1, purchaseId });
    tables.appointmentServices.push({ id: 3, appointmentId: 1, serviceId: FACIAL, priceAtBooking: 75 });
    await expect(svc.packages.useCredit(deskCtx('receptionist'), { appointmentId: 1, lineId: 3, purchaseId })).rejects.toMatchObject({ code: 'package' });
    tables.packagePurchases[0].sessionsTotal = 3;
    tables.packagePurchases[0].expiresAt = new Date(Date.now() - 1000);
    await expect(svc.packages.useCredit(deskCtx('receptionist'), { appointmentId: 1, lineId: 3, purchaseId })).rejects.toMatchObject({ code: 'package' });
    tables.packagePurchases[0].expiresAt = null;
    const pay = tables.payments.find((p: any) => p.paymentType === 'package');
    await svc.refund(deskCtx('admin'), { paymentId: pay.id, amount: '100', reason: 'Moving away', confirmedManual: true, idempotencyKey: 'pkgrefundkey00001' });
    expect(tables.packagePurchases[0].status).toBe('refunded');
    const refundRow = tables.payments.find((p: any) => p.status === 'refunded');
    expect(refundRow).toMatchObject({ amount: -100, packagePurchaseId: pay.packagePurchaseId });
    const sum = await svc.packages.customerSummary(deskCtx('receptionist'), 7);
    expect(sum.purchases[0]).toMatchObject({ state: 'refunded', remaining: 0 });
    await expect(svc.packages.useCredit(deskCtx('receptionist'), { appointmentId: 1, lineId: 3, purchaseId })).rejects.toMatchObject({ code: 'package' });
  });

  it('a payment link sale adds the credits once Stripe confirms; an expired link cancels the pending purchase', async () => {
    const { svc } = makeService();
    seed();
    await setup(svc);
    stripe.createCheckoutSession.mockImplementation(async (req: any) => ({ id: `cs_p_${req.metadata.attemptId}`, url: `https://checkout.stripe.com/c/pay/cs_p_${req.metadata.attemptId}`, expiresAt: null }));
    const link = await svc.packages.sell(deskCtx('receptionist'), { customerId: 7, packageId: PKG, method: 'link' });
    expect(link).toMatchObject({ name: 'Facial package of 3', amountCents: 24000 });
    const attempt = tables.paymentAttempts.find((a: any) => a.purpose === 'package_purchase');
    expect(stripe.createCheckoutSession.mock.calls[0][0].metadata).toMatchObject({ purpose: 'package_purchase', purchaseId: link.purchaseId });
    stripe.sessions[`cs_p_${attempt.id}`] = { id: `cs_p_${attempt.id}`, status: 'complete', paymentStatus: 'paid', mode: 'payment', amountTotal: 24000, currency: 'usd', paymentIntentId: 'pi_pkg', livemode: false, metadata: { attemptId: String(attempt.id), purpose: 'package_purchase' } };
    await svc.handleWebhook(event('evt_p1', 'checkout.session.completed', { id: `cs_p_${attempt.id}` }), 'good');
    await svc.handleWebhook(event('evt_p2', 'checkout.session.completed', { id: `cs_p_${attempt.id}` }), 'good');
    const pays = tables.payments.filter((p: any) => p.paymentType === 'package');
    expect(pays).toHaveLength(1);
    expect(pays[0]).toMatchObject({ amount: 240, paymentMethod: 'onlineCard', paymentProvider: 'stripe', providerPaymentIntentId: 'pi_pkg' });
    expect(tables.packagePurchases[0]).toMatchObject({ status: 'active' });

    const link2 = await svc.packages.sell(deskCtx('receptionist'), { customerId: 7, packageId: PKG, method: 'link' });
    const attempt2 = tables.paymentAttempts.filter((a: any) => a.purpose === 'package_purchase').pop();
    await svc.releaseAttempt(attempt2.id, 'expired', 'link expired');
    expect(tables.packagePurchases.find((p: any) => String(p.id) === link2.purchaseId).status).toBe('cancelled');
    stripe.createCheckoutSession.mockReset();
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
