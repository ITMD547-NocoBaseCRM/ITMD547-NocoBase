// Stripe Terminal, server-driven: the desk sends an appointment balance to a card reader, the customer taps or
// inserts a card, and the payment is recorded like an online one (once, checked against what was asked).
//
// Owner decisions (2026-12-13): Admin, Manager and Receptionist can charge on a reader (Staff cannot); readers are
// set up by Admin and Manager. Tested with Stripe's simulated reader; a real reader is registered with its code.
//
// Flow: charge() creates a payment attempt (source card_reader) and a card_present PaymentIntent for the amount,
// then asks the reader to collect it. The panel polls status(); a payment_intent.succeeded webhook also records it,
// so closing the browser loses nothing. A decline or a cancel leaves nothing recorded.

import type { Application } from '@nocobase/server';
import { fromCents, toCents } from './money';
import type { ProviderIntent, ProviderReader } from './provider';

const plain = (row: any) => (row?.get ? row.get({ plain: true }) : row);
export const READER_SOURCE = 'card_reader';
const KEY_RE = /^[A-Za-z0-9_-]{16,80}$/;

export type ReaderOutcome = 'waiting' | 'succeeded' | 'failed' | 'cancelled';

/** What the panel should show for an intent and the reader's current action. */
export function outcomeOf(intent: Pick<ProviderIntent, 'status' | 'lastError'>, reader: Pick<ProviderReader, 'action'> | null, intentId: string): { outcome: ReaderOutcome; message: string | null } {
  if (intent.status === 'succeeded') return { outcome: 'succeeded', message: null };
  if (intent.status === 'canceled') return { outcome: 'cancelled', message: null };
  const action = reader?.action && reader.action.paymentIntentId === intentId ? reader.action : null;
  if (action?.status === 'failed') return { outcome: 'failed', message: action.failureMessage || intent.lastError || 'The card was not accepted.' };
  if (intent.status === 'requires_payment_method' && intent.lastError) return { outcome: 'failed', message: intent.lastError };
  return { outcome: 'waiting', message: null };
}

type Svc = {
  provider(): any;
  settings(): Promise<any>;
  appointmentSummary(appointmentId: any, transaction?: any): Promise<{ summary: any; totalKnown: boolean }>;
  refreshAppointmentStatus(appointmentId: any, transaction?: any): Promise<any>;
  enrichPayment(paymentId: any, paymentIntentId: string | null): Promise<void>;
  audit(action: string, actor: any, refs: any, details?: any, transaction?: any): Promise<void>;
  notifyFinance(key: string, title: string, content: string, url?: string): Promise<void>;
};

export class CardReaders {
  constructor(
    private readonly app: Application,
    private readonly svc: Svc,
    private readonly opts: { desk: string[]; finance: string[]; mode: 'test' | 'live' | null; locationId: string | null },
    private readonly fail: (code: string, message: string, status?: number) => Error,
  ) {}

  private get db(): any {
    return this.app.db as any;
  }
  private repo(name: string): any {
    return this.db.getRepository(name);
  }
  private require(actor: { roles: string[] }, roles: string[], message: string) {
    if (!actor.roles.some((r) => roles.includes(r))) throw this.fail('forbidden', message, 403);
  }
  private stripe(): any {
    const p = this.svc.provider();
    if (!p) throw this.fail('not_configured', 'Stripe is not set up.', 409);
    return p;
  }
  private async safely<T>(run: () => Promise<T>, message: string): Promise<T> {
    try {
      return await run();
    } catch (error: any) {
      if (error?.status && error?.code) throw error; // our own errors
      const msg = String(error?.raw?.message || error?.message || '');
      this.app.logger.warn('payments: card reader call failed', { error: msg.slice(0, 200) });
      throw this.fail('reader', msg && error?.type === 'StripeInvalidRequestError' ? `${message} (${msg})` : message, 502);
    }
  }

  // ---------- setup (Admin and Manager) ----------

  async setup(actor: { roles: string[] }) {
    this.require(actor, this.opts.finance, 'Only Admin and Manager can set up card readers.');
    const p = this.stripe();
    const [locations, readers] = await this.safely(() => Promise.all([p.listLocations(), p.listReaders()]), 'Stripe could not be reached.');
    return { mode: this.opts.mode, fixedLocationId: this.opts.locationId, locations, readers };
  }

  /** Registers a reader. A simulated one (test mode) needs no code. A location is created when none is given. */
  async addReader(actor: { roles: string[] }, input: any) {
    this.require(actor, this.opts.finance, 'Only Admin and Manager can set up card readers.');
    const p = this.stripe();
    const simulated = input?.simulated === true;
    if (simulated && this.opts.mode === 'live') throw this.fail('mode', 'Simulated readers are only for test mode.', 409);
    const code = simulated ? 'simulated-wpe' : String(input?.registrationCode || '').trim();
    if (!simulated && !/^[a-z0-9-]{3,40}$/i.test(code)) throw this.fail('code', 'Enter the registration code shown on the reader.', 422);
    const label = String(input?.label || '').trim().slice(0, 60) || (simulated ? 'Simulated reader' : 'Front desk reader');
    let locationId = this.opts.locationId || String(input?.locationId || '').trim() || null;
    if (!locationId) {
      const a = input?.address || {};
      const need = ['displayName', 'line1', 'city', 'state', 'postalCode'];
      if (need.some((k) => !String(a[k] || '').trim())) throw this.fail('address', 'Enter the salon name and address for the reader location (Stripe requires it).', 422);
      const loc: { id: string } = await this.safely(
        () => p.createLocation({ displayName: String(a.displayName).trim().slice(0, 100), line1: String(a.line1).trim(), city: String(a.city).trim(), state: String(a.state).trim(), postalCode: String(a.postalCode).trim(), country: String(a.country || 'US').trim().toUpperCase() }),
        'Stripe could not create the location.',
      );
      locationId = loc.id;
    }
    const reader: ProviderReader = await this.safely(() => p.registerReader({ registrationCode: code, label, locationId }), 'Stripe could not register the reader.');
    await this.svc.audit('reader_registered', actor, {}, { readerId: reader.id, label, simulated });
    return reader;
  }

  // ---------- the desk (Admin, Manager, Receptionist) ----------

  async readers(actor: { roles: string[] }) {
    this.require(actor, this.opts.desk, 'You do not have access to card readers.');
    const p = this.svc.provider();
    if (!p) return { readers: [], testMode: this.opts.mode !== 'live' };
    const readers: ProviderReader[] = await this.safely(() => p.listReaders(), 'Stripe could not be reached.');
    return { readers: readers.map((r) => ({ id: r.id, label: r.label || r.deviceType || r.id, status: r.status, simulated: r.simulated, busy: !!r.action && r.action.status === 'in_progress' })), testMode: this.opts.mode !== 'live' };
  }

  /** Sends (part of) an appointment's outstanding balance to a reader. */
  async charge(actor: { id: any; label: string; roles: string[] }, input: any) {
    this.require(actor, this.opts.desk, 'You do not have access to card readers.');
    const p = this.stripe();
    if (!KEY_RE.test(String(input?.idempotencyKey || ''))) throw this.fail('request', 'Please reload and try again.', 400);
    const readerId = String(input?.readerId || '');
    if (!/^tmr_[A-Za-z0-9]+$/.test(readerId)) throw this.fail('reader', 'Choose a card reader.', 422);
    const dup = plain(await this.repo('paymentAttempts').findOne({ filter: { idempotencyKey: input.idempotencyKey } }));
    if (dup) return { attemptId: String(dup.id), duplicate: true };
    const settings = await this.svc.settings();

    const appointment = plain(await this.repo('appointments').findOne({ filterByTk: input?.appointmentId }));
    if (!appointment) throw this.fail('appointment', 'Appointment not found.', 404);
    if (appointment.status === 'cancelled') throw this.fail('cancelled', 'This appointment is cancelled.', 409);
    const { summary, totalKnown } = await this.svc.appointmentSummary(appointment.id);
    if (!totalKnown) throw this.fail('total', 'This appointment has no price yet.', 409);
    let amountCents = summary.outstandingCents;
    if (input?.amount !== undefined && input?.amount !== null && input?.amount !== '') {
      try {
        amountCents = toCents(String(input.amount));
      } catch {
        throw this.fail('amount', 'Enter an amount, e.g. 45.00.', 422);
      }
    }
    if (amountCents <= 0) throw this.fail('amount', 'Nothing is due on this appointment.', 409);
    if (amountCents > summary.outstandingCents) throw this.fail('amount', `That is more than the outstanding balance ($${fromCents(summary.outstandingCents)}).`, 409);
    if (amountCents < 50) throw this.fail('amount', 'Card payments must be at least $0.50.', 422);
    const busy = plain(await this.repo('paymentAttempts').findOne({ filter: { source: READER_SOURCE, providerReaderId: readerId, status: { $in: ['created', 'open'] } } }));
    if (busy) throw this.fail('busy', 'This reader is already waiting for a card. Cancel that payment first.', 409);

    const attempt = plain(await this.repo('paymentAttempts').create({
      values: {
        purpose: 'appointment_balance', source: READER_SOURCE, status: 'created', amountCents, currency: settings.currency, appointmentId: appointment.id,
        customerId: appointment.customerId, idempotencyKey: input.idempotencyKey, providerReaderId: readerId, createdByUserId: actor.id ?? null,
      },
    }));
    const failAttempt = async (reason: string) => {
      await this.repo('paymentAttempts').update({ filterByTk: attempt.id, values: { status: 'failed', resolvedAt: new Date(), lastError: reason.slice(0, 250) } });
    };
    let intent: ProviderIntent;
    try {
      intent = await this.safely(
        () => p.createCardPresentIntent({
          amountCents, currency: settings.currency, description: `Appointment #${appointment.id}`, idempotencyKey: `reader-${input.idempotencyKey}`,
          metadata: { attemptId: String(attempt.id), appointmentId: String(appointment.id), customerId: String(appointment.customerId ?? ''), source: READER_SOURCE },
        }),
        'Stripe could not start the payment.',
      );
    } catch (error) {
      await failAttempt('payment intent not created');
      throw error;
    }
    await this.repo('paymentAttempts').update({ filterByTk: attempt.id, values: { status: 'open', providerPaymentIntentId: intent.id } });
    try {
      await this.safely(() => p.processOnReader(readerId, intent.id), 'The reader could not start the payment. Check that it is switched on and online.');
    } catch (error) {
      await p.cancelIntent(intent.id).catch(() => undefined);
      await failAttempt('reader could not start');
      throw error;
    }
    await this.svc.audit('reader_payment_started', actor, { appointmentId: appointment.id, attemptId: attempt.id }, { amountCents, readerId });
    return { attemptId: String(attempt.id), amountCents, duplicate: false };
  }

  private async attemptFor(actor: { roles: string[] }, attemptId: any) {
    this.require(actor, this.opts.desk, 'You do not have access to card readers.');
    const a = plain(await this.repo('paymentAttempts').findOne({ filterByTk: attemptId }));
    if (!a || a.source !== READER_SOURCE) throw this.fail('attempt', 'Card reader payment not found.', 404);
    return a;
  }

  /** Polled by the panel: waiting / succeeded (recorded) / failed / cancelled. */
  async status(actor: { roles: string[] }, attemptId: any) {
    const a = await this.attemptFor(actor, attemptId);
    if (a.status === 'succeeded' || a.paymentId) return { outcome: 'succeeded' as ReaderOutcome, paymentId: a.paymentId ? String(a.paymentId) : null };
    if (a.status === 'cancelled') return { outcome: 'cancelled' as ReaderOutcome };
    if (a.status === 'failed' || a.status === 'exception') return { outcome: 'failed' as ReaderOutcome, message: a.lastError || a.exceptionReason || null };
    const p = this.stripe();
    const [intent, reader] = await this.safely(() => Promise.all([p.retrieveIntent(a.providerPaymentIntentId), p.retrieveReader(a.providerReaderId).catch(() => null)]), 'Stripe could not be reached.');
    const o = outcomeOf(intent, reader, a.providerPaymentIntentId);
    if (o.outcome === 'succeeded') {
      const r = await this.record(intent);
      return { outcome: r.recorded || r.reason === 'already_recorded' ? ('succeeded' as ReaderOutcome) : ('failed' as ReaderOutcome), paymentId: r.paymentId ? String(r.paymentId) : null, message: r.recorded || r.reason === 'already_recorded' ? null : 'The payment needs review on the Payments page.' };
    }
    if (o.outcome === 'failed') {
      // Declined or failed on the reader: nothing was charged. Close it so the desk can try again.
      await p.cancelIntent(a.providerPaymentIntentId).catch(() => undefined);
      await this.repo('paymentAttempts').update({ filterByTk: a.id, values: { status: 'failed', resolvedAt: new Date(), lastError: String(o.message || '').slice(0, 250) } });
      return { outcome: 'failed' as ReaderOutcome, message: o.message };
    }
    if (o.outcome === 'cancelled') {
      await this.repo('paymentAttempts').update({ filterByTk: a.id, values: { status: 'cancelled', resolvedAt: new Date() } });
      return { outcome: 'cancelled' as ReaderOutcome };
    }
    return { outcome: 'waiting' as ReaderOutcome };
  }

  /** The desk cancels: the reader stops waiting and nothing is charged (unless the card was already approved). */
  async cancel(actor: { roles: string[] }, attemptId: any) {
    const a = await this.attemptFor(actor, attemptId);
    if (a.status !== 'open' && a.status !== 'created') return this.status(actor, attemptId);
    const p = this.stripe();
    await p.cancelReaderAction(a.providerReaderId).catch(() => undefined);
    const intent: ProviderIntent = await this.safely(() => p.retrieveIntent(a.providerPaymentIntentId), 'Stripe could not be reached.');
    if (intent.status === 'succeeded') return this.status(actor, attemptId); // too late: it was paid, so record it
    await p.cancelIntent(intent.id).catch(() => undefined);
    await this.repo('paymentAttempts').update({ filterByTk: a.id, values: { status: 'cancelled', resolvedAt: new Date() } });
    await this.svc.audit('reader_payment_cancelled', actor, { appointmentId: a.appointmentId, attemptId: a.id }, {});
    return { outcome: 'cancelled' as ReaderOutcome };
  }

  /** Test mode: a simulated reader "reads" a test card (approved, or declined). */
  async simulateTap(actor: { roles: string[] }, attemptId: any, decline: boolean) {
    const a = await this.attemptFor(actor, attemptId);
    if (this.opts.mode === 'live') throw this.fail('mode', 'Only in test mode.', 409);
    const p = this.stripe();
    await this.safely(() => p.simulateCardTap(a.providerReaderId, decline), 'The simulated reader did not respond.');
    return { ok: true };
  }

  /** Regular check: reader payments still waiting after 10 minutes are recorded if paid, else closed. */
  async sweepOpen() {
    const p = this.svc.provider();
    if (!p) return;
    const before = new Date(Date.now() - 10 * 60000).toISOString();
    const open = (await this.repo('paymentAttempts').find({ filter: { source: READER_SOURCE, status: { $in: ['created', 'open'] }, createdAt: { $lt: before } }, limit: 50 })).map(plain);
    for (const a of open) {
      if (!a.providerPaymentIntentId) {
        await this.repo('paymentAttempts').update({ filterByTk: a.id, values: { status: 'failed', resolvedAt: new Date(), lastError: 'not started' } });
        continue;
      }
      const intent: ProviderIntent = await p.retrieveIntent(a.providerPaymentIntentId);
      if (intent.status === 'succeeded') {
        await this.record(intent);
        continue;
      }
      await p.cancelReaderAction(a.providerReaderId).catch(() => undefined);
      await p.cancelIntent(intent.id).catch(() => undefined);
      await this.repo('paymentAttempts').update({ filterByTk: a.id, values: { status: 'expired', resolvedAt: new Date(), lastError: 'no card within 10 minutes' } });
    }
  }

  /** Records a succeeded card-present payment once (from status() or the payment_intent.succeeded webhook). */
  async record(intent: ProviderIntent): Promise<{ recorded: boolean; reason?: string; paymentId?: any }> {
    if (intent.status !== 'succeeded') return { recorded: false, reason: 'not_paid' };
    const attempt0 = plain(intent.metadata?.attemptId ? await this.repo('paymentAttempts').findOne({ filterByTk: intent.metadata.attemptId }) : null);
    if (!attempt0 || attempt0.source !== READER_SOURCE) return { recorded: false, reason: 'unknown_attempt' };
    const mismatch =
      attempt0.providerPaymentIntentId && attempt0.providerPaymentIntentId !== intent.id ? 'intent' :
      intent.amountReceived !== Number(attempt0.amountCents) ? 'amount' :
      String(intent.currency).toLowerCase() !== String(attempt0.currency).toLowerCase() ? 'currency' :
      intent.livemode !== (this.opts.mode === 'live') ? 'environment' : null;
    if (mismatch) {
      await this.repo('paymentAttempts').update({ filterByTk: attempt0.id, values: { status: 'exception', exceptionReason: `mismatch:${mismatch}`, resolvedAt: new Date() } });
      await this.svc.notifyFinance(`mismatch:${attempt0.id}`, 'Payment needs review', `A card reader payment for appointment #${attempt0.appointmentId} did not match what was asked (${mismatch}). It was not recorded automatically.`);
      return { recorded: false, reason: `mismatch_${mismatch}` };
    }
    const transaction = await this.db.sequelize.transaction();
    transaction.__bwAppointmentChange = { source: 'card_reader', actorLabel: 'Card reader', reason: 'Paid on the card reader' };
    let paymentId: any = null;
    try {
      const attempt = plain(await this.db.getModel('paymentAttempts').findOne({ where: { id: attempt0.id }, lock: transaction.LOCK.UPDATE, transaction }));
      if (attempt.status === 'succeeded' || attempt.paymentId) {
        await transaction.commit();
        return { recorded: false, reason: 'already_recorded', paymentId: attempt.paymentId };
      }
      const existing = plain(await this.repo('payments').findOne({ filter: { providerPaymentIntentId: intent.id, status: 'paid' }, transaction }));
      if (existing) paymentId = existing.id;
      else {
        const created = await this.repo('payments').create({
          values: {
            customerId: attempt.customerId, appointmentId: attempt.appointmentId, amount: Number(fromCents(Number(attempt.amountCents))), currency: attempt.currency,
            status: 'paid', paymentDate: new Date(), paymentMethod: 'card', paymentType: 'service', paymentProvider: 'stripe',
            providerPaymentIntentId: intent.id, paymentAttemptId: attempt.id, transactionReference: intent.id, notes: 'Paid on the card reader.',
          },
          transaction,
        });
        paymentId = created.get('id');
      }
      await this.svc.refreshAppointmentStatus(attempt.appointmentId, transaction);
      await this.repo('paymentAttempts').update({ filterByTk: attempt.id, values: { status: 'succeeded', paymentId, resolvedAt: new Date() }, transaction });
      await this.svc.audit('payment_recorded', null, { paymentId, appointmentId: attempt.appointmentId, attemptId: attempt.id }, { amountCents: Number(attempt.amountCents), method: 'card_reader' }, transaction);
      await transaction.commit();
    } catch (error: any) {
      await transaction.rollback();
      if (error?.name === 'SequelizeUniqueConstraintError') {
        const again = plain(await this.repo('payments').findOne({ filter: { providerPaymentIntentId: intent.id, status: 'paid' } }));
        if (again) return { recorded: false, reason: 'already_recorded', paymentId: again.id };
      }
      throw error;
    }
    await this.svc.enrichPayment(paymentId, intent.id).catch(() => undefined); // card, receipt, Stripe fee
    return { recorded: true, paymentId };
  }
}
