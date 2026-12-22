import { Op } from '@nocobase/database';
import PluginNotificationManagerServer from '@nocobase/plugin-notification-manager';
import type { Application } from '@nocobase/server';
import { randomUUID } from 'node:crypto';
import { StripeConfig, publicConfig, readStripeConfig } from './config';
import { formatCents, fromCents, toCents } from './money';
import { PaymentSettings, bookingOptions, readPaymentSettings, validateSettings } from './policy';
import { PaymentProvider, ProviderCheckoutState, StripeProvider, loadStripeSdk } from './provider';
import { MEMBERSHIP_PURPOSE, MembershipBilling } from './memberships';
import { PACKAGE_PURPOSE, PackageCredits } from './packages';
import { DISPUTE_OPEN, PaymentDisputes, STATUS_LABELS as DISPUTE_LABELS } from './disputes';
import { PaymentPayouts } from './payouts';
import { CardReaders, READER_SOURCE } from './terminal';
import { RangeError_, addDays as addDaysYmd, breakdown, resolveRange, startOfDay, validTimeZone, ymdIn } from './revenue';
import { ReportQueryError, filterRows, pageOf, parseReportQuery, toReportRow, totalsOf } from './report';
import { canMoveAttempt, checkoutOutcome, refundOutcome, summarize } from './status';

/**
 * Centralised payment service. Every payment entry point (public booking, front-desk checkout, payment links,
 * refunds, webhooks, the reconciliation sweep) goes through here. Amounts are always computed on the server from
 * the appointment's price snapshots; Stripe-specific calls live in provider.ts.
 *
 * Money is recorded in the existing `payments` table with its existing conventions:
 *   status 'paid' (amount > 0) for money received, a separate status 'refunded' row (amount < 0) for money returned.
 * Nothing is ever recorded as paid because of a redirect or a client message: only a verified webhook or a
 * server-side retrieval from Stripe confirms a payment.
 */

export class PaymentError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

const plain = (row: any) => (row?.get ? row.get({ plain: true }) : row);
const FINANCE_ROLES = ['root', 'admin', 'manager'];
const DESK_ROLES = [...FINANCE_ROLES, 'receptionist'];
const KEY_RE = /^[A-Za-z0-9_-]{16,80}$/;
const cents = (v: unknown) => {
  if (v === null || v === undefined || v === '') return 0;
  return toCents(typeof v === 'number' ? v : String(v));
};

export type Actor = { id: number | null; label: string; roles: string[] };

export class PaymentService {
  readonly config: StripeConfig = readStripeConfig();
  private providerInstance: PaymentProvider | null | undefined;
  private sweeping = false;
  private membershipBilling?: MembershipBilling;
  private packageCredits?: PackageCredits;
  private paymentDisputes?: PaymentDisputes;
  private paymentPayouts?: PaymentPayouts;
  private cardReaders?: CardReaders;

  constructor(private readonly app: Application) {}

  private get db(): any {
    return this.app.db;
  }

  private repo(name: string): any {
    return this.db.getRepository(name);
  }

  private model(name: string): any {
    return this.db.getModel(name);
  }

  /** Memberships on Stripe Billing (see memberships.ts). */
  get memberships(): MembershipBilling {
    if (!this.membershipBilling) {
      this.membershipBilling = new MembershipBilling(this.app, this as any, { desk: DESK_ROLES, finance: FINANCE_ROLES }, (code, message, status) => new PaymentError(code, message, status));
    }
    return this.membershipBilling;
  }

  /** Package credits (see packages.ts). */
  get disputes(): PaymentDisputes {
    if (!this.paymentDisputes) {
      this.paymentDisputes = new PaymentDisputes(this.app, this as any, { finance: FINANCE_ROLES }, (code, message, status) => new PaymentError(code, message, status));
    }
    return this.paymentDisputes;
  }

  get readers(): CardReaders {
    if (!this.cardReaders) {
      this.cardReaders = new CardReaders(this.app, this as any, { desk: DESK_ROLES, finance: FINANCE_ROLES, mode: this.config.mode, locationId: this.config.terminalLocationId }, (code, message, status) => new PaymentError(code, message, status));
    }
    return this.cardReaders;
  }

  /** Card reader actions (cardReaders:*). */
  async cardReader(ctx: any, action: string, input: any) {
    const actor = this.actor(ctx);
    switch (action) {
      case 'setup':
        return this.readers.setup(actor);
      case 'addReader':
        return this.readers.addReader(actor, input);
      case 'list':
        return this.readers.readers(actor);
      case 'charge':
        return this.readers.charge(actor, input);
      case 'status':
        return this.readers.status(actor, input?.attemptId);
      case 'cancel':
        return this.readers.cancel(actor, input?.attemptId);
      case 'simulateTap':
        return this.readers.simulateTap(actor, input?.attemptId, input?.decline === true);
      default:
        throw new PaymentError('request', 'Unknown action.', 400);
    }
  }

  get payouts(): PaymentPayouts {
    if (!this.paymentPayouts) {
      this.paymentPayouts = new PaymentPayouts(this.app, this as any, { finance: FINANCE_ROLES }, (code, message, status) => new PaymentError(code, message, status));
    }
    return this.paymentPayouts;
  }

  /** Payments → Payouts (Admin and Manager): payouts arriving in the range, with their reconciliation. */
  async listPayouts(ctx: any, input: any) {
    const actor = this.actor(ctx);
    this.requireRole(actor, FINANCE_ROLES, 'Only Admin and Manager can see payouts.');
    let q;
    try {
      q = parseReportQuery({ from: input?.from, to: input?.to });
    } catch (error: any) {
      if (error instanceof ReportQueryError) throw new PaymentError('query', error.message, 422);
      throw error;
    }
    return this.payouts.list(actor, q);
  }

  /** "Sync with Stripe" on the payouts list: reads the last 90 days of payouts again. */
  async syncPayouts(ctx: any) {
    const actor = this.actor(ctx);
    this.requireRole(actor, FINANCE_ROLES, 'Only Admin and Manager can sync payouts.');
    try {
      return await this.payouts.syncRecent(actor);
    } catch (error: any) {
      if (error instanceof PaymentError) throw error;
      this.app.logger.warn('payments: payout sync failed', { error: error?.message });
      throw new PaymentError('provider', 'Stripe could not be reached. Please try again.', 502);
    }
  }

  /** Payments → Disputes (Admin and Manager). */
  async listDisputes(ctx: any) {
    const actor = this.actor(ctx);
    this.requireRole(actor, FINANCE_ROLES, 'Only Admin and Manager can see disputes.');
    return this.disputes.list(ctx, actor);
  }

  get packages(): PackageCredits {
    if (!this.packageCredits) {
      this.packageCredits = new PackageCredits(this.app, this as any, { desk: DESK_ROLES, finance: FINANCE_ROLES }, (code, message, status) => new PaymentError(code, message, status));
    }
    return this.packageCredits;
  }

  // ------------------------------------------------------------------ configuration

  /** The Stripe provider, or null when Stripe isn't configured / the SDK isn't installed. */
  provider(): PaymentProvider | null {
    if (this.providerInstance !== undefined) return this.providerInstance;
    try {
      this.providerInstance = this.config.configured && loadStripeSdk() ? new StripeProvider(this.config) : null;
    } catch (error: any) {
      this.app.logger.warn('payments: Stripe client could not be created', { error: error?.message });
      this.providerInstance = null;
    }
    return this.providerInstance;
  }

  onlineAvailable() {
    return !!this.provider();
  }

  publicConfig() {
    return publicConfig(this.config, !!loadStripeSdk());
  }

  async settingsRow() {
    return plain(await this.repo('paymentSettings').findOne({ sort: ['id'] })) || {};
  }

  async settings(): Promise<PaymentSettings> {
    return readPaymentSettings(await this.settingsRow());
  }

  // ------------------------------------------------------------------ who is asking

  actor(ctx: any): Actor {
    const user = ctx?.state?.currentUser;
    const roles: string[] = ctx?.state?.currentRoles?.length ? ctx.state.currentRoles : [ctx?.state?.currentRole].filter(Boolean);
    return { id: user?.id ?? null, label: user?.nickname || user?.username || user?.email || 'Unknown user', roles: roles.map(String) };
  }

  requireRole(actor: Actor, allowed: string[], message = 'You do not have permission for this payment action.') {
    if (!actor.id) throw new PaymentError('unauthenticated', 'Please sign in.', 401);
    if (!actor.roles.some((r) => allowed.includes(r))) throw new PaymentError('forbidden', message, 403);
  }

  // ------------------------------------------------------------------ amounts

  /**
   * The approved amount payable for an appointment: the sum of its service price snapshots. null when any line has
   * no price (unpriced services can't be paid online; the front desk records what was actually paid).
   */
  async appointmentTotalCents(appointmentId: any, transaction?: any): Promise<number | null> {
    const lines = (await this.repo('appointmentServices').find({ filter: { appointmentId }, fields: ['id', 'priceAtBooking'], transaction })).map(plain);
    if (!lines.length) return null;
    if (lines.some((l: any) => l.priceAtBooking === null || l.priceAtBooking === undefined)) return null;
    return lines.reduce((sum: number, l: any) => sum + cents(l.priceAtBooking), 0);
  }

  async appointmentSummary(appointmentId: any, transaction?: any) {
    const appointment = plain(await this.repo('appointments').findOne({ filterByTk: appointmentId, fields: ['id', 'status', 'customerId', 'startTime', 'paymentStatus'], transaction }));
    if (!appointment) throw new PaymentError('not_found', 'Appointment not found.', 404);
    const totalCents = await this.appointmentTotalCents(appointmentId, transaction);
    const rows = (await this.repo('payments').find({ filter: { appointmentId }, sort: ['paymentDate', 'createdAt'], transaction })).map(plain);
    const open = (await this.repo('paymentAttempts').find({ filter: { appointmentId, status: { $in: ['created', 'open'] } }, transaction })).map(plain);
    const pendingCents = open.reduce((s: number, a: any) => s + Number(a.amountCents || 0), 0);
    // Completed refunds the customer no longer owes lower the amount due (see paymentRefunds.stillOwed).
    const waived = (await this.repo('paymentRefunds').find({ filter: { appointmentId, status: 'succeeded', stillOwed: false }, transaction })).map(plain);
    const waivedCents = waived.reduce((s: number, r: any) => s + Number(r.amountCents || 0), 0);
    const coveredCents = await this.packages.coveredCents(appointmentId, transaction);
    const summary = summarize({
      waivedCents,
      coveredCents,
      totalCents: totalCents ?? 0,
      // Tips are not part of the price, so they never pay down the balance.
      rows: rows.filter((r: any) => r.paymentType !== 'tip').map((r: any) => ({ status: r.status, amountCents: cents(r.amount) })),
      pendingCents,
      cancelled: appointment.status === 'cancelled',
    });
    return { appointment, totalKnown: totalCents !== null, summary, rows, openAttempts: open };
  }

  /** Recomputes appointments.paymentStatus (inside the caller's transaction when given). */
  async refreshAppointmentStatus(appointmentId: any, transaction?: any) {
    if (!appointmentId) return null;
    const { summary, appointment } = await this.appointmentSummary(appointmentId, transaction);
    if (appointment.paymentStatus !== summary.paymentStatus) {
      await this.model('appointments').update({ paymentStatus: summary.paymentStatus }, { where: { id: appointmentId }, transaction, hooks: false });
    }
    return summary;
  }

  /** Booking-page quote: payment options for a total in cents (server-computed). */
  async quote(totalCents: number | null) {
    const settings = await this.settings();
    if (totalCents === null) return { online: false, options: [{ key: 'studio', label: 'Pay at the studio', dueTodayCents: 0, remainingCents: 0 }], policyText: settings.policyText, currency: settings.currency, priceUnknown: true };
    return { online: this.onlineAvailable() && settings.onlinePaymentsEnabled, options: bookingOptions(totalCents, settings, this.onlineAvailable()), policyText: settings.policyText, currency: settings.currency, priceUnknown: false };
  }

  // ------------------------------------------------------------------ audit and notifications

  async audit(action: string, actor: Partial<Actor> | null, refs: { paymentId?: any; appointmentId?: any; refundId?: any; attemptId?: any }, details?: any, transaction?: any) {
    await this.repo('paymentAuditEvents').create({
      values: { action, actorUserId: actor?.id ?? null, actorLabel: actor?.label ?? 'System', ...refs, details: details ?? null },
      transaction,
    });
  }

  private async financeUserIds(): Promise<number[]> {
    const rows = await this.repo('rolesUsers').find({ filter: { roleName: { $in: ['admin', 'manager'] } } });
    return [...new Set<number>(rows.map((r: any) => Number(r.get('userId'))).filter((n: number) => Number.isFinite(n)))];
  }

  private async channel(): Promise<string | null> {
    const existing = await this.repo('notificationChannels')?.findOne({ filter: { notificationType: 'in-app-message' }, sort: ['createdAt'] });
    return existing ? String(existing.get('name')) : null;
  }

  /** In-app notice to Admin + Manager, once per key. Never contains card data or customer health information. */
  async notifyFinance(key: string, title: string, content: string, url = '/admin') {
    try {
      if (await this.repo('paymentAuditEvents').findOne({ filter: { action: `notice:${key}` } })) return;
      await this.audit(`notice:${key}`, null, {}, { title });
      const channelName = await this.channel();
      const manager: any = this.app.pm.get(PluginNotificationManagerServer as any);
      const ids = await this.financeUserIds();
      if (!channelName || !manager?.send || !ids.length) return;
      await manager.send({ channelName, triggerFrom: 'payments', message: { title, content, options: { url, paymentsKey: key } }, receivers: { type: 'userId', value: ids } });
    } catch (error: any) {
      this.app.logger.warn('payments: notification failed', { error: error?.message });
    }
  }

  // ------------------------------------------------------------------ Stripe Checkout

  /**
   * Starts a Checkout Session for an appointment. Used by the public booking flow (holdsAppointment = true: the
   * appointment is a temporary hold until paid) and by front-desk payment links. The amount is computed by the
   * caller from server data and validated here against the outstanding balance.
   */
  async startCheckout(input: {
    appointmentId: any; customerId: any; onlineBookingId?: any; purpose: 'appointment_full' | 'appointment_deposit' | 'appointment_balance';
    source: 'online_booking' | 'payment_link'; amountCents: number; holdsAppointment: boolean; description: string; customerEmail?: string | null;
    successPath: string; cancelPath: string; idempotencyKey: string; createdByUserId?: number | null; expiresInMinutes?: number;
  }) {
    const provider = this.provider();
    const settings = await this.settings();
    if (!provider || !settings.onlinePaymentsEnabled) throw new PaymentError('online_unavailable', 'Online payment is not available right now. You can pay at the studio.', 409);
    if (!Number.isSafeInteger(input.amountCents) || input.amountCents < 50) throw new PaymentError('amount', 'This amount cannot be paid online.', 422); // Stripe minimum: $0.50
    const existing = plain(await this.repo('paymentAttempts').findOne({ filter: { idempotencyKey: input.idempotencyKey } }));
    if (existing?.checkoutUrl && existing.status === 'open') return { attemptId: String(existing.id), url: existing.checkoutUrl, expiresAt: existing.expiresAt };

    // Validate against the current balance (an obsolete link or a second tab can't collect more than is owed).
    const { summary, totalKnown } = await this.appointmentSummary(input.appointmentId);
    if (!totalKnown) throw new PaymentError('price_unknown', 'This appointment has services without a price, so it cannot be paid online.', 422);
    if (input.amountCents > summary.outstandingCents - summary.pendingCents && !input.holdsAppointment) {
      throw new PaymentError('amount', `The amount is more than what is still owed (${formatCents(Math.max(0, summary.outstandingCents - summary.pendingCents))}, including payments in progress).`, 409);
    }
    if (input.holdsAppointment && input.amountCents > summary.outstandingCents) throw new PaymentError('amount', 'The amount is more than the appointment total.', 409);

    const minutes = Math.max(30, Math.min(1440, input.expiresInMinutes ?? settings.reservationMinutes));
    const expiresAt = new Date(Date.now() + minutes * 60_000);
    const attempt = await this.repo('paymentAttempts').create({
      values: {
        purpose: input.purpose, source: input.source, status: 'created', amountCents: input.amountCents, currency: settings.currency,
        appointmentId: input.appointmentId, customerId: input.customerId, onlineBookingId: input.onlineBookingId ?? null,
        holdsAppointment: input.holdsAppointment, idempotencyKey: input.idempotencyKey, expiresAt, createdByUserId: input.createdByUserId ?? null,
      },
    });
    const attemptId = String(attempt.get('id'));
    try {
      const base = this.config.publicBaseUrl;
      const checkout = await provider.createCheckoutSession({
        amountCents: input.amountCents, currency: settings.currency, description: input.description.slice(0, 120),
        customerEmail: input.customerEmail || null,
        // Internal references only: no names, health or profile information.
        metadata: { attemptId, appointmentId: String(input.appointmentId), customerId: String(input.customerId), purpose: input.purpose, ...(input.onlineBookingId ? { onlineBookingId: String(input.onlineBookingId) } : {}) },
        successUrl: `${base}${input.successPath}`, cancelUrl: `${base}${input.cancelPath}`, expiresAt, idempotencyKey: `checkout-${attemptId}`,
      });
      await this.model('paymentAttempts').update({ status: 'open', providerCheckoutId: checkout.id, checkoutUrl: checkout.url }, { where: { id: attemptId } });
      await this.refreshAppointmentStatus(input.appointmentId);
      return { attemptId, url: checkout.url, expiresAt };
    } catch (error: any) {
      await this.model('paymentAttempts').update({ status: 'failed', lastError: String(error?.message || 'checkout failed').slice(0, 250), resolvedAt: new Date() }, { where: { id: attemptId } });
      // Type, code and parameter name only: Stripe messages can echo request values.
      this.app.logger.warn('payments: checkout creation failed', { attemptId, error: error?.type || 'error', code: error?.code || null, param: error?.param || null });
      throw new PaymentError('provider', 'We could not start the online payment. Please try again, or choose to pay at the studio.', 502);
    }
  }

  /** Cancels an open checkout attempt (e.g. a newer link replaces it, or the appointment was cancelled). */
  async cancelAttempt(attempt: any, reason: string) {
    if (!['created', 'open'].includes(attempt.status)) return;
    const provider = this.provider();
    if (attempt.providerCheckoutId && provider) {
      try {
        await provider.expireCheckoutSession(attempt.providerCheckoutId);
      } catch (error: any) {
        // Already expired or completed: the session state decides below.
        const state = await provider.retrieveCheckoutSession(attempt.providerCheckoutId).catch(() => null);
        if (state && checkoutOutcome({ status: state.status, payment_status: state.paymentStatus }) === 'paid') return this.confirmFromSession(state);
      }
    }
    await this.model('paymentAttempts').update({ status: 'cancelled', resolvedAt: new Date(), lastError: reason.slice(0, 250) }, { where: { id: attempt.id, status: { [Op.in]: ['created', 'open'] } } });
    await this.refreshAppointmentStatus(attempt.appointmentId);
  }

  // ------------------------------------------------------------------ payment confirmation

  /**
   * Records a successful Checkout payment exactly once. The session comes from a verified webhook or a server-side
   * retrieval; it must match the attempt (amount, currency, environment, reference) or it is flagged, never recorded.
   */
  async confirmFromSession(state: ProviderCheckoutState) {
    if (state.mode === 'subscription' || state.metadata?.purpose === MEMBERSHIP_PURPOSE) return this.memberships.onCheckoutComplete(state);
    if (checkoutOutcome({ status: state.status, payment_status: state.paymentStatus }) !== 'paid') return { recorded: false, reason: 'not_paid' };
    const attemptId = state.metadata?.attemptId;
    const attempt0 = plain(attemptId ? await this.repo('paymentAttempts').findOne({ filterByTk: attemptId }) : await this.repo('paymentAttempts').findOne({ filter: { providerCheckoutId: state.id } }));
    if (!attempt0) {
      await this.notifyFinance(`unknown-session:${state.id}`, 'Payment received for an unknown checkout', `Stripe reported a paid Checkout Session (${state.id}) that does not match any payment attempt. Check it in the Stripe Dashboard.`);
      return { recorded: false, reason: 'unknown_attempt' };
    }
    const mismatch =
      (attempt0.providerCheckoutId && attempt0.providerCheckoutId !== state.id) ? 'session' :
      state.amountTotal !== Number(attempt0.amountCents) ? 'amount' :
      String(state.currency || '').toLowerCase() !== String(attempt0.currency || '').toLowerCase() ? 'currency' :
      state.livemode !== (this.config.mode === 'live') ? 'environment' : null;
    if (mismatch) {
      await this.model('paymentAttempts').update({ status: 'exception', exceptionReason: `mismatch:${mismatch}`, resolvedAt: new Date() }, { where: { id: attempt0.id } });
      await this.audit('payment_mismatch', null, { attemptId: attempt0.id, appointmentId: attempt0.appointmentId }, { mismatch, sessionId: state.id });
      await this.notifyFinance(`mismatch:${attempt0.id}`, 'Payment needs review', `A Stripe payment for appointment #${attempt0.appointmentId} did not match what was expected (${mismatch}). It was not recorded automatically. Check it in Stripe and on the Payments page.`);
      return { recorded: false, reason: `mismatch_${mismatch}` };
    }
    if (attempt0.purpose === PACKAGE_PURPOSE) return this.packages.onCheckoutPaid(state, attempt0);

    const transaction = await this.db.sequelize.transaction();
    transaction.__bwAppointmentChange = { source: 'online_payment', actorLabel: 'Online payment', reason: 'Paid online' };
    let outcome: any = null;
    try {
      const attempt = plain(await this.model('paymentAttempts').findOne({ where: { id: attempt0.id }, lock: transaction.LOCK.UPDATE, transaction }));
      if (attempt.status === 'succeeded' || attempt.paymentId) {
        await transaction.commit();
        return { recorded: false, reason: 'already_recorded', paymentId: attempt.paymentId };
      }
      const appointment = plain(await this.model('appointments').findOne({ where: { id: attempt.appointmentId }, lock: transaction.LOCK.UPDATE, transaction }));
      let paymentId: any = null;
      const existing = state.paymentIntentId ? plain(await this.repo('payments').findOne({ filter: { providerPaymentIntentId: state.paymentIntentId, status: 'paid' }, transaction })) : null;
      if (existing) paymentId = existing.id;
      else {
        const created = await this.repo('payments').create({
          values: {
            customerId: attempt.customerId, appointmentId: attempt.appointmentId, amount: Number(fromCents(Number(attempt.amountCents))), currency: attempt.currency,
            status: 'paid', paymentDate: new Date(), paymentMethod: 'onlineCard', paymentType: attempt.purpose === 'appointment_deposit' ? 'deposit' : 'service',
            paymentProvider: 'stripe', providerCheckoutId: state.id, providerPaymentIntentId: state.paymentIntentId, paymentAttemptId: attempt.id,
            transactionReference: state.paymentIntentId, notes: attempt.source === 'payment_link' ? 'Paid online with a payment link.' : 'Paid online when booking.',
          },
          transaction,
        });
        paymentId = created.get('id');
      }

      // Pay-online booking: confirm the held appointment if its slot is still valid.
      let exception: string | null = null;
      if (attempt.holdsAppointment && appointment) {
        if (appointment.status === 'cancelled') exception = await this.reinstateHold(appointment, transaction);
        if (attempt.onlineBookingId) {
          await this.model('onlineBookings').update({ status: exception ? 'payment_exception' : 'booked' }, { where: { id: attempt.onlineBookingId }, transaction });
        }
      }
      const summary = await this.refreshAppointmentStatus(attempt.appointmentId, transaction);
      if (!exception && summary && summary.netCents > summary.totalCents && summary.totalCents > 0) exception = 'overpaid';
      await this.model('paymentAttempts').update(
        { status: exception ? 'exception' : 'succeeded', paymentId, providerPaymentIntentId: state.paymentIntentId, resolvedAt: new Date(), exceptionReason: exception },
        { where: { id: attempt.id }, transaction },
      );
      await this.audit('payment_recorded', null, { paymentId, appointmentId: attempt.appointmentId, attemptId: attempt.id }, { amountCents: Number(attempt.amountCents), method: 'onlineCard', exception }, transaction);
      await transaction.commit();
      outcome = { recorded: true, paymentId, attempt, exception };
    } catch (error) {
      await transaction.rollback();
      throw error;
    }

    // After commit: fee / receipt details (best effort), booking follow-ups, exception notices.
    this.enrichPayment(outcome.paymentId, state.paymentIntentId).catch(() => undefined);
    if (outcome.attempt.holdsAppointment && !outcome.exception) this.app.emit('bw.payments.bookingPaid', { onlineBookingId: outcome.attempt.onlineBookingId, appointmentId: outcome.attempt.appointmentId });
    if (outcome.exception) {
      await this.notifyFinance(`exception:${outcome.attempt.id}`, 'Paid booking needs attention',
        outcome.exception === 'overpaid'
          ? `Appointment #${outcome.attempt.appointmentId} has now been paid more than its total. Review it on the Payments page and refund the difference if appropriate.`
          : `A customer paid for appointment #${outcome.attempt.appointmentId}, but the time could not be confirmed (${outcome.exception}). The payment was recorded; please contact the customer to rebook or refund.`);
    }
    return outcome;
  }

  /** The hold expired before payment arrived. Restore it if the slot is still free; otherwise report why not. */
  private async reinstateHold(appointment: any, transaction: any): Promise<string | null> {
    const availability = (this.app as any).appointmentAvailability;
    if (!availability) return 'availability_unavailable';
    const lines = (await this.repo('appointmentServices').find({ filter: { appointmentId: appointment.id }, fields: ['serviceId', 'durationAtBooking'], transaction })).map(plain);
    const durationMinutes = Math.round((new Date(appointment.endTime).getTime() - new Date(appointment.startTime).getTime()) / 60000);
    try {
      const engine = availability.service(transaction);
      await engine.lockStaff([appointment.staffId]);
      await engine.assertBookingSlot({ staffId: appointment.staffId, startTime: new Date(appointment.startTime), durationMinutes, serviceIds: lines.map((l: any) => l.serviceId), excludeAppointmentId: appointment.id });
    } catch {
      return 'slot_no_longer_available';
    }
    // Through the repository so the CRM's appointment hooks (change history, reminders) run.
    await this.repo('appointments').update({ filterByTk: appointment.id, values: { status: 'scheduled' }, transaction });
    return null;
  }

  async enrichPayment(paymentId: any, paymentIntentId: string | null) {
    const provider = this.provider();
    if (!provider || !paymentIntentId || !paymentId) return;
    const d = await provider.paymentDetails(paymentIntentId);
    await this.model('payments').update(
      { providerChargeId: d.chargeId, receiptUrl: d.receiptUrl, processingFee: d.feeCents === null ? null : Number(fromCents(d.feeCents)), cardBrand: d.cardBrand, cardLast4: d.cardLast4 },
      { where: { id: paymentId }, hooks: false },
    );
    // A dispute can arrive before its payment is recorded; link it now that the charge is known.
    await this.disputes.linkPending().catch((error: any) => this.app.logger.warn('payments: dispute link failed', { error: error?.message }));
  }

  /** The Checkout Session ended without payment (expired / failed): release the hold if there is one. */
  async releaseAttempt(attemptId: any, status: 'expired' | 'failed', reason: string) {
    const transaction = await this.db.sequelize.transaction();
    // Shown in the appointment's change history.
    transaction.__bwAppointmentChange = { source: 'online_payment', actorLabel: 'Online payment', reason: 'Payment not completed in time' };
    let released: any = null;
    try {
      const attempt = plain(await this.model('paymentAttempts').findOne({ where: { id: attemptId }, lock: transaction.LOCK.UPDATE, transaction }));
      if (!attempt || !canMoveAttempt(attempt.status, status) || !['created', 'open'].includes(attempt.status)) {
        await transaction.commit();
        return null;
      }
      await this.model('paymentAttempts').update({ status, resolvedAt: new Date(), lastError: reason.slice(0, 250) }, { where: { id: attempt.id }, transaction });
      if (attempt.holdsAppointment) {
        const appointment = plain(await this.model('appointments').findOne({ where: { id: attempt.appointmentId }, lock: transaction.LOCK.UPDATE, transaction }));
        const paid = await this.repo('payments').count({ filter: { appointmentId: attempt.appointmentId, status: 'paid' }, transaction });
        if (appointment && appointment.status === 'scheduled' && !paid) {
          await this.repo('appointments').update({ filterByTk: appointment.id, values: { status: 'cancelled' }, transaction });
          if (attempt.onlineBookingId) await this.model('onlineBookings').update({ status: 'payment_expired' }, { where: { id: attempt.onlineBookingId }, transaction });
          released = appointment.id;
        }
      }
      await this.refreshAppointmentStatus(attempt.appointmentId, transaction);
      await this.audit(`attempt_${status}`, null, { attemptId: attempt.id, appointmentId: attempt.appointmentId }, { reason, releasedHold: !!released }, transaction);
      await transaction.commit();
      if (attempt.purpose === PACKAGE_PURPOSE) await this.packages.onAttemptReleased(attempt);
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
    return released;
  }

  // ------------------------------------------------------------------ webhooks

  /**
   * Verified Stripe webhook. Returns the HTTP status to answer with:
   *   200 – processed, a duplicate, or deliberately ignored; 400 – bad signature / malformed; 500 – processing
   *   failed (Stripe retries; the event row stays 'failed' for the reconciliation sweep).
   */
  async handleWebhook(rawBody: Buffer, signature: string | undefined): Promise<{ status: number; body: any }> {
    const provider = this.provider();
    if (!provider) return { status: 503, body: { error: 'payments_not_configured' } };
    if (!signature) return { status: 400, body: { error: 'missing_signature' } };
    let event: any;
    try {
      event = provider.verifyWebhook(rawBody, signature);
    } catch {
      return { status: 400, body: { error: 'invalid_signature' } };
    }
    if (!event?.id || !event?.type) return { status: 400, body: { error: 'malformed' } };
    // Test-mode events never touch live records (and vice versa).
    const envMode = this.config.mode === 'live';
    const eventKey = `${event.livemode ? 'live' : 'test'}:${event.id}`;
    let row: any = plain(await this.repo('paymentWebhookEvents').findOne({ filter: { eventKey } }));
    if (row && (row.status === 'processed' || row.status === 'ignored')) return { status: 200, body: { received: true, duplicate: true } };
    if (!row) {
      try {
        row = plain(await this.repo('paymentWebhookEvents').create({ values: { eventKey, eventType: event.type, objectId: event.data?.object?.id || null, status: 'received', receivedAt: new Date() } }));
      } catch (error: any) {
        if (error?.name === 'SequelizeUniqueConstraintError') return { status: 200, body: { received: true, duplicate: true } };
        throw error;
      }
    }
    if (!!event.livemode !== envMode) {
      await this.model('paymentWebhookEvents').update({ status: 'ignored', processedAt: new Date(), lastError: 'environment mismatch' }, { where: { id: row.id } });
      return { status: 200, body: { received: true, ignored: true } };
    }
    try {
      const handled = await this.processEvent(event);
      await this.model('paymentWebhookEvents').update({ status: handled ? 'processed' : 'ignored', processedAt: new Date(), attempts: Number(row.attempts || 0) + 1, lastError: null }, { where: { id: row.id } });
      return { status: 200, body: { received: true } };
    } catch (error: any) {
      await this.model('paymentWebhookEvents').update({ status: 'failed', attempts: Number(row.attempts || 0) + 1, lastError: String(error?.message || 'error').slice(0, 250) }, { where: { id: row.id } });
      this.app.logger.error('payments: webhook processing failed', { eventType: event.type, error: error?.message });
      return { status: 500, body: { error: 'processing_failed' } };
    }
  }

  /** Returns true when the event changed or confirmed something, false when it is not relevant. */
  private async processEvent(event: any): Promise<boolean> {
    const provider = this.provider()!;
    const obj = event.data?.object || {};
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        // Re-read from Stripe instead of trusting the payload's state.
        const state = await provider.retrieveCheckoutSession(obj.id);
        if (state.mode === 'subscription') {
          await this.memberships.onCheckoutComplete(state);
          return true;
        }
        if (checkoutOutcome({ status: state.status, payment_status: state.paymentStatus }) !== 'paid') return true; // async method still processing
        await this.confirmFromSession(state);
        return true;
      }
      case 'checkout.session.expired':
      case 'checkout.session.async_payment_failed': {
        const attempt = plain(await this.repo('paymentAttempts').findOne({ filter: { providerCheckoutId: obj.id } }));
        if (!attempt) return false;
        const state = await provider.retrieveCheckoutSession(obj.id);
        if (state.mode === 'subscription' ? state.status === 'complete' : checkoutOutcome({ status: state.status, payment_status: state.paymentStatus }) === 'paid') {
          await this.confirmFromSession(state);
          return true;
        }
        await this.releaseAttempt(attempt.id, event.type === 'checkout.session.expired' ? 'expired' : 'failed', event.type);
        return true;
      }
      // Memberships (Stripe Billing): payments, failures and subscription changes.
      case 'invoice.paid':
        return this.memberships.onInvoicePaid(obj.id);
      case 'invoice.payment_failed':
        return this.memberships.onInvoiceFailed(obj.id);
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
        return this.memberships.onSubscriptionChanged(obj.id);
      case 'refund.created':
      case 'refund.updated':
      case 'refund.failed': {
        await this.syncRefund(obj.id);
        return true;
      }
      case 'charge.refunded': {
        const open = (await this.repo('paymentRefunds').find({ filter: { status: 'pending', provider: 'stripe', providerRefundId: { $ne: null } } })).map(plain);
        for (const r of open) await this.syncRefund(r.providerRefundId);
        return true;
      }
      case 'payout.created':
      case 'payout.updated':
      case 'payout.paid':
      case 'payout.failed':
      case 'payout.canceled': {
        await this.payouts.onEvent(event.type, obj);
        return true;
      }
      case 'payment_intent.succeeded': {
        // Card reader payments (Checkout payments are recorded from checkout.session.completed).
        if (obj?.metadata?.source !== READER_SOURCE) return false;
        const provider = this.provider();
        if (provider) await this.readers.record(await provider.retrieveIntent(obj.id));
        return true;
      }
      case 'charge.dispute.created':
      case 'charge.dispute.updated':
      case 'charge.dispute.closed':
      case 'charge.dispute.funds_withdrawn':
      case 'charge.dispute.funds_reinstated': {
        await this.disputes.onEvent(event.type, obj);
        return true;
      }
      default:
        return false;
    }
  }

  // ------------------------------------------------------------------ studio payments

  /** Front-desk checkout panel for one appointment (Admin, Manager, Receptionist). */
  async deskSummary(ctx: any, appointmentId: any) {
    this.requireRole(this.actor(ctx), DESK_ROLES);
    const data = await this.appointmentSummary(appointmentId);
    const settings = await this.settings();
    const finance = this.actor(ctx).roles.some((r) => FINANCE_ROLES.includes(r));
    const refundRows = (await this.repo('paymentRefunds').find({ filter: { appointmentId }, sort: ['-createdAt'] })).map(plain);
    const lines = (await this.repo('appointmentServices').find({ filter: { appointmentId }, fields: ['id', 'serviceId', 'priceAtBooking'] })).map(plain);
    const credits = await this.packages.appointmentCredits(data.appointment, lines);
    return {
      appointmentId: String(appointmentId), appointmentStatus: data.appointment.status, totalKnown: data.totalKnown, currency: settings.currency, ...data.summary,
      payments: data.rows.map((r: any) => ({
        id: String(r.id), amountCents: cents(r.amount), status: r.status, method: r.paymentMethod, type: r.paymentType, provider: r.paymentProvider || 'manual',
        paidAt: r.paymentDate || r.createdAt, reference: r.transactionReference || null, receiptUrl: r.receiptUrl || null, card: r.cardLast4 ? `${r.cardBrand || 'card'} •••• ${r.cardLast4}` : null,
      })),
      refunds: refundRows.map((r: any) => ({ id: String(r.id), paymentId: String(r.paymentId), amountCents: Number(r.amountCents), status: r.status, reason: r.reason, stillOwed: r.stillOwed !== false, requestedBy: r.requestedByLabel, at: r.createdAt })),
      credits,
      openLinks: data.openAttempts.filter((a: any) => a.source === 'payment_link').map((a: any) => ({ id: String(a.id), amountCents: Number(a.amountCents), expiresAt: a.expiresAt, url: a.checkoutUrl })),
      actions: {
        cash: settings.cashEnabled, link: settings.paymentLinksEnabled && settings.onlinePaymentsEnabled && this.onlineAvailable(), refund: finance,
      },
    };
  }

  /** Records cash (or another payment taken outside Stripe). Explicit confirmation; at most the outstanding balance. */
  async recordManualPayment(ctx: any, input: any) {
    const actor = this.actor(ctx);
    this.requireRole(actor, DESK_ROLES);
    const settings = await this.settings();
    const method = input?.method === 'other' ? 'other' : 'cash';
    if (method === 'cash' && !settings.cashEnabled) throw new PaymentError('disabled', 'Cash payments are switched off in Payment Settings.', 409);
    if (input?.confirmed !== true) throw new PaymentError('confirm', 'Please confirm that the money was received.', 422);
    if (!KEY_RE.test(String(input?.idempotencyKey || ''))) throw new PaymentError('request', 'Please reload and try again.', 400);
    let amountCents: number;
    try {
      amountCents = toCents(String(input?.amount ?? ''));
    } catch {
      throw new PaymentError('amount', 'Enter the amount received, e.g. 45.00.', 422);
    }
    if (amountCents <= 0) throw new PaymentError('amount', 'Enter an amount greater than zero.', 422);
    const reference = String(input?.reference || '').trim().slice(0, 120);
    if (method === 'other' && !reference) throw new PaymentError('reference', 'Enter the reference of the payment taken outside the CRM.', 422);
    const notes = String(input?.notes || '').trim().slice(0, 500);

    const dup = plain(await this.repo('payments').findOne({ filter: { idempotencyKey: input.idempotencyKey } }));
    if (dup) return { paymentId: String(dup.id), duplicate: true, summary: await this.deskSummary(ctx, dup.appointmentId) };
    const transaction = await this.db.sequelize.transaction();
    let paymentId: any;
    try {
      const appointment = plain(await this.model('appointments').findOne({ where: { id: input.appointmentId }, lock: transaction.LOCK.UPDATE, transaction }));
      if (!appointment) throw new PaymentError('not_found', 'Appointment not found.', 404);
      if (appointment.status === 'cancelled') throw new PaymentError('cancelled', 'This appointment is cancelled.', 409);
      const { summary, totalKnown } = await this.appointmentSummary(appointment.id, transaction);
      if (totalKnown && amountCents > summary.outstandingCents) throw new PaymentError('amount', `That is more than the outstanding balance (${formatCents(summary.outstandingCents)}).`, 409);
      const created = await this.repo('payments').create({
        values: {
          customerId: appointment.customerId, appointmentId: appointment.id, amount: Number(fromCents(amountCents)), currency: settings.currency, status: 'paid',
          paymentDate: new Date(), paymentMethod: method, paymentType: 'service', paymentProvider: 'manual', transactionReference: reference || null,
          notes: [notes, `Recorded by ${actor.label}.`].filter(Boolean).join(' '), idempotencyKey: input.idempotencyKey,
        },
        transaction,
        context: ctx,
      });
      paymentId = created.get('id');
      await this.refreshAppointmentStatus(appointment.id, transaction);
      await this.audit('manual_payment_recorded', actor, { paymentId, appointmentId: appointment.id }, { amountCents, method, reference: reference || null }, transaction);
      await transaction.commit();
    } catch (error: any) {
      await transaction.rollback();
      if (error?.name === 'SequelizeUniqueConstraintError') {
        const again = plain(await this.repo('payments').findOne({ filter: { idempotencyKey: input.idempotencyKey } }));
        if (again) return { paymentId: String(again.id), duplicate: true, summary: await this.deskSummary(ctx, again.appointmentId) };
      }
      throw error;
    }
    return { paymentId: String(paymentId), duplicate: false, summary: await this.deskSummary(ctx, input.appointmentId) };
  }

  /**
   * Payments overview → "Add payment" (Admin and Manager): money received outside Stripe (cash, card on a terminal
   * not connected to the CRM, bank transfer, mobile payment, other). Linked to a customer and optionally to one of
   * their appointments (then the appointment's payment status is updated). Never edits an existing payment.
   */
  async recordPayment(ctx: any, input: any) {
    const actor = this.actor(ctx);
    this.requireRole(actor, FINANCE_ROLES, 'Only Admin and Manager can add payments here.');
    const settings = await this.settings();
    const METHODS = ['cash', 'card', 'bankTransfer', 'mobilePayment', 'other'];
    const TYPES = ['service', 'deposit', 'tip', 'other'];
    const method = String(input?.method || '');
    if (!METHODS.includes(method)) throw new PaymentError('method', 'Choose how the customer paid.', 422);
    const type = String(input?.type || '');
    if (!TYPES.includes(type)) throw new PaymentError('type', 'Choose what the payment is for.', 422);
    if (method === 'cash' && !settings.cashEnabled) throw new PaymentError('disabled', 'Cash payments are switched off in Payment Settings.', 409);
    if (input?.confirmed !== true) throw new PaymentError('confirm', 'Please confirm that the money was received.', 422);
    if (!KEY_RE.test(String(input?.idempotencyKey || ''))) throw new PaymentError('request', 'Please reload and try again.', 400);
    let amountCents: number;
    try {
      amountCents = toCents(String(input?.amount ?? ''));
    } catch {
      throw new PaymentError('amount', 'Enter the amount received, e.g. 45.00.', 422);
    }
    if (amountCents <= 0) throw new PaymentError('amount', 'Enter an amount greater than zero.', 422);
    const reference = String(input?.reference || '').trim().slice(0, 120);
    if (method === 'other' && !reference) throw new PaymentError('reference', 'Enter a reference for a payment taken another way.', 422);
    const notes = String(input?.notes || '').trim().slice(0, 500);
    let paidAt = new Date();
    if (input?.paidAt) {
      const d = new Date(String(input.paidAt));
      if (Number.isNaN(d.getTime())) throw new PaymentError('date', 'Choose a valid payment date.', 422);
      if (d.getTime() > Date.now() + 5 * 60000) throw new PaymentError('date', 'The payment date cannot be in the future.', 422);
      if (d.getTime() < Date.now() - 400 * 86400000) throw new PaymentError('date', 'The payment date is too far in the past.', 422);
      paidAt = d;
    }

    const dup = plain(await this.repo('payments').findOne({ filter: { idempotencyKey: input.idempotencyKey } }));
    if (dup) return { paymentId: String(dup.id), duplicate: true };
    const transaction = await this.db.sequelize.transaction();
    let paymentId: any;
    let appointmentId: any = null;
    try {
      const customer = plain(await this.model('customers').findOne({ where: { id: input?.customerId ?? null }, transaction }));
      if (!customer) throw new PaymentError('customer', 'Choose the customer who paid.', 422);
      if (input?.appointmentId !== undefined && input?.appointmentId !== null && input?.appointmentId !== '') {
        const appointment = plain(await this.model('appointments').findOne({ where: { id: input.appointmentId }, lock: transaction.LOCK.UPDATE, transaction }));
        if (!appointment || String(appointment.customerId) !== String(customer.id)) throw new PaymentError('appointment', 'That appointment does not belong to this customer.', 422);
        if (appointment.status === 'cancelled' && type !== 'tip') throw new PaymentError('cancelled', 'This appointment is cancelled.', 409);
        if (type !== 'tip') {
          const { summary, totalKnown } = await this.appointmentSummary(appointment.id, transaction);
          if (totalKnown && amountCents > summary.outstandingCents) throw new PaymentError('amount', `That is more than the outstanding balance (${formatCents(summary.outstandingCents)}).`, 409);
        }
        appointmentId = appointment.id;
      } else if (type === 'service' || type === 'deposit') {
        throw new PaymentError('appointment', 'Choose the appointment this payment is for.', 422);
      }
      const created = await this.repo('payments').create({
        values: {
          customerId: customer.id, appointmentId, amount: Number(fromCents(amountCents)), currency: settings.currency, status: 'paid',
          paymentDate: paidAt, paymentMethod: method, paymentType: type, paymentProvider: 'manual', transactionReference: reference || null,
          notes: [notes, `Recorded by ${actor.label}.`].filter(Boolean).join(' '), idempotencyKey: input.idempotencyKey,
        },
        transaction,
        context: ctx,
      });
      paymentId = created.get('id');
      if (appointmentId) await this.refreshAppointmentStatus(appointmentId, transaction);
      await this.audit('manual_payment_recorded', actor, { paymentId, appointmentId }, { amountCents, method, type, reference: reference || null, paidAt: paidAt.toISOString() }, transaction);
      await transaction.commit();
    } catch (error: any) {
      await transaction.rollback();
      if (error?.name === 'SequelizeUniqueConstraintError') {
        const again = plain(await this.repo('payments').findOne({ filter: { idempotencyKey: input.idempotencyKey } }));
        if (again) return { paymentId: String(again.id), duplicate: true };
      }
      throw error;
    }
    return { paymentId: String(paymentId), duplicate: false };
  }

  /** "Add payment" form: customers matching a search, or one customer's recent appointments with what is still due. */
  async recordPaymentOptions(ctx: any, input: any) {
    const actor = this.actor(ctx);
    this.requireRole(actor, FINANCE_ROLES, 'Only Admin and Manager can add payments here.');
    const settings = await this.settings();
    if (input?.customerId) {
      const appts = (
        await this.repo('appointments').find({ filter: { customerId: input.customerId }, sort: ['-startTime'], limit: 25, fields: ['id', 'startTime', 'status'] })
      ).map(plain);
      const out = [];
      for (const a of appts) {
        const { summary, totalKnown } = await this.appointmentSummary(a.id);
        out.push({ id: String(a.id), startTime: a.startTime, status: a.status, totalCents: totalKnown ? summary.totalCents : null, outstandingCents: totalKnown ? summary.outstandingCents : null });
      }
      return { appointments: out, cashEnabled: !!settings.cashEnabled };
    }
    const q = String(input?.search || '').trim().slice(0, 60);
    if (q.length < 2) return { customers: [], cashEnabled: !!settings.cashEnabled };
    // Every word must match the first name, last name, email or phone ("pay test", "555-0112").
    const words = q.split(/\s+/).filter(Boolean).slice(0, 4);
    const filter = { $and: words.map((w) => ({ $or: ['firstName', 'lastName', 'email', 'phone'].map((f) => ({ [f]: { $includes: w } })) })) };
    const rows = (await this.repo('customers').find({ filter, limit: 20, fields: ['id', 'firstName', 'lastName', 'email', 'phone'] })).map(plain);
    return {
      customers: rows.map((c: any) => ({ id: String(c.id), name: [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'Customer', contact: c.email || c.phone || '' })),
      cashEnabled: !!settings.cashEnabled,
    };
  }

  /** Payment link for the outstanding balance (or an authorised part of it). Replaces older open links. */
  async createPaymentLink(ctx: any, input: any) {
    const actor = this.actor(ctx);
    this.requireRole(actor, DESK_ROLES);
    const settings = await this.settings();
    if (!settings.paymentLinksEnabled) throw new PaymentError('disabled', 'Payment links are switched off in Payment Settings.', 409);
    const appointment = plain(await this.repo('appointments').findOne({ filterByTk: input?.appointmentId, appends: ['customer'] }));
    if (!appointment) throw new PaymentError('not_found', 'Appointment not found.', 404);
    if (appointment.status === 'cancelled') throw new PaymentError('cancelled', 'This appointment is cancelled.', 409);
    // Older open links for this appointment stop working first (no two links can collect the same balance).
    const open = (await this.repo('paymentAttempts').find({ filter: { appointmentId: appointment.id, source: 'payment_link', status: { $in: ['created', 'open'] } } })).map(plain);
    for (const a of open) await this.cancelAttempt(a, 'replaced by a new payment link');
    const { summary, totalKnown } = await this.appointmentSummary(appointment.id);
    if (!totalKnown) throw new PaymentError('price_unknown', 'This appointment has services without a price.', 422);
    let amountCents = summary.outstandingCents - summary.pendingCents;
    if (input?.amount !== undefined && input?.amount !== null && input?.amount !== '') {
      try {
        amountCents = toCents(String(input.amount));
      } catch {
        throw new PaymentError('amount', 'Enter an amount like 45.00.', 422);
      }
    }
    if (amountCents <= 0) throw new PaymentError('paid', 'Nothing is owed on this appointment.', 409);
    const result = await this.startCheckout({
      appointmentId: appointment.id, customerId: appointment.customerId, purpose: 'appointment_balance', source: 'payment_link', amountCents,
      holdsAppointment: false, description: 'BeautyWithin appointment payment', customerEmail: appointment.customer?.email || null,
      successPath: '/booking/paid', cancelPath: '/booking/paid?cancelled=1', idempotencyKey: `link-${randomUUID()}`, createdByUserId: actor.id, expiresInMinutes: 24 * 60,
    });
    await this.audit('payment_link_created', actor, { appointmentId: appointment.id, attemptId: result.attemptId }, { amountCents });
    return { ...result, amountCents };
  }

  // ------------------------------------------------------------------ refunds

  /** Admin / Manager: full or partial refund of one payment, with a reason. Never more than what is left. */
  async refund(ctx: any, input: any) {
    const actor = this.actor(ctx);
    this.requireRole(actor, FINANCE_ROLES, 'Only Admin and Manager can refund payments.');
    const reason = String(input?.reason || '').trim().slice(0, 500);
    if (!reason) throw new PaymentError('reason', 'Enter the reason for the refund.', 422);
    const stillOwedGiven = typeof input?.stillOwed === 'boolean';
    let stillOwed: boolean = stillOwedGiven ? input.stillOwed : true;
    if (!KEY_RE.test(String(input?.idempotencyKey || ''))) throw new PaymentError('request', 'Please reload and try again.', 400);
    let amountCents: number;
    try {
      amountCents = toCents(String(input?.amount ?? ''));
    } catch {
      throw new PaymentError('amount', 'Enter the refund amount, e.g. 30.00.', 422);
    }
    if (amountCents <= 0) throw new PaymentError('amount', 'Enter an amount greater than zero.', 422);
    const existing = plain(await this.repo('paymentRefunds').findOne({ filter: { idempotencyKey: input.idempotencyKey } }));
    if (existing) return { refundId: String(existing.id), status: existing.status, duplicate: true };

    const transaction = await this.db.sequelize.transaction();
    let refund: any;
    let payment: any;
    try {
      payment = plain(await this.model('payments').findOne({ where: { id: input.paymentId }, lock: transaction.LOCK.UPDATE, transaction }));
      if (!payment || payment.status !== 'paid' || cents(payment.amount) <= 0) throw new PaymentError('not_refundable', 'Only a received payment can be refunded.', 409);
      const dispute = plain(await this.repo('paymentDisputes').findOne({ filter: { paymentId: payment.id, status: { $in: [...DISPUTE_OPEN, 'lost'] } }, transaction }));
      if (dispute) {
        throw new PaymentError('disputed', dispute.status === 'lost'
          ? 'This payment was disputed and the dispute was lost: the money has already gone back to the customer.'
          : 'This payment is under a card dispute. Resolve it in the Stripe Dashboard instead of refunding.', 409);
      }
      // "Still owed?" is about an appointment's balance; payments without an appointment (packages, memberships) skip it.
      if (payment.appointmentId && !stillOwedGiven) throw new PaymentError('still_owed', 'Choose whether the customer still owes the refunded amount.', 422);
      if (!payment.appointmentId) stillOwed = true;
      if (payment.paymentProvider === 'stripe' && input?.confirmedManual === true) throw new PaymentError('request', 'Stripe payments are refunded through Stripe.', 400);
      const previous = (await this.repo('paymentRefunds').find({ filter: { paymentId: payment.id, status: { $in: ['pending', 'succeeded'] } }, transaction })).map(plain);
      const already = previous.reduce((s: number, r: any) => s + Number(r.amountCents || 0), 0);
      const remaining = cents(payment.amount) - already;
      if (amountCents > remaining) throw new PaymentError('amount', `At most ${formatCents(Math.max(0, remaining))} can still be refunded on this payment (including refunds in progress).`, 409);
      const provider = payment.paymentProvider === 'stripe' ? 'stripe' : 'manual';
      if (provider === 'manual' && input?.confirmedManual !== true) throw new PaymentError('confirm', 'Confirm that you returned the money to the customer.', 422);
      refund = plain(await this.repo('paymentRefunds').create({
        values: {
          paymentId: payment.id, appointmentId: payment.appointmentId, customerId: payment.customerId, amountCents, currency: payment.currency || 'usd', reason,
          status: 'pending', provider, idempotencyKey: input.idempotencyKey, requestedByUserId: actor.id, requestedByLabel: actor.label, stillOwed,
        },
        transaction,
      }));
      await this.audit('refund_requested', actor, { paymentId: payment.id, appointmentId: payment.appointmentId, refundId: refund.id }, { amountCents, provider, reason, stillOwed }, transaction);
      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }

    if (refund.provider === 'manual') {
      await this.completeRefund(refund.id, null);
      return { refundId: String(refund.id), status: 'succeeded' };
    }
    const prov = this.provider();
    if (!prov || !payment.providerPaymentIntentId) {
      await this.model('paymentRefunds').update({ status: 'failed', failureReason: 'Stripe is not configured' }, { where: { id: refund.id } });
      throw new PaymentError('provider', 'Stripe is not available, so the refund was not sent. Nothing was refunded.', 503);
    }
    try {
      const r = await prov.createRefund({ paymentIntentId: payment.providerPaymentIntentId, amountCents, idempotencyKey: `refund-${refund.id}`, metadata: { refundId: String(refund.id), paymentId: String(payment.id) } });
      await this.model('paymentRefunds').update({ providerRefundId: r.id }, { where: { id: refund.id } });
      await this.applyRefundState(refund.id, r.status, r.failureReason, r.id);
    } catch (error: any) {
      // Uncertain outcome: keep it pending (Stripe's idempotency key makes a retry safe); reconciliation follows up.
      await this.model('paymentRefunds').update({ failureReason: String(error?.message || 'error').slice(0, 250) }, { where: { id: refund.id } });
      this.app.logger.warn('payments: refund request failed', { refundId: refund.id, error: error?.type || error?.code || 'error' });
      throw new PaymentError('provider', 'Stripe did not confirm the refund yet. It stays pending and will be checked again automatically.', 502);
    }
    const latest = plain(await this.repo('paymentRefunds').findOne({ filterByTk: refund.id }));
    return { refundId: String(refund.id), status: latest.status };
  }

  async syncRefund(providerRefundId: string) {
    const prov = this.provider();
    if (!prov) return;
    const refund = plain(await this.repo('paymentRefunds').findOne({ filter: { providerRefundId } }));
    if (!refund) return;
    const r = await prov.retrieveRefund(providerRefundId);
    await this.applyRefundState(refund.id, r.status, r.failureReason, r.id);
  }

  private async applyRefundState(refundId: any, status: string | null, failureReason: string | null, providerRefundId: string) {
    const outcome = refundOutcome(status);
    if (outcome === 'succeeded') return this.completeRefund(refundId, providerRefundId);
    if (outcome === 'failed' || outcome === 'cancelled') {
      const [n] = await this.model('paymentRefunds').update({ status: outcome, failureReason: failureReason || outcome, completedAt: new Date() }, { where: { id: refundId, status: 'pending' } });
      if (n) await this.notifyFinance(`refund-failed:${refundId}`, 'Refund failed', `A refund could not be completed (${failureReason || outcome}). Nothing was returned to the customer. Check it on the Payments page.`);
    }
  }

  /** A confirmed refund: write the negative 'refunded' payments row once and refresh the appointment. */
  private async completeRefund(refundId: any, providerRefundId: string | null) {
    const transaction = await this.db.sequelize.transaction();
    let packagePurchaseId: any = null;
    try {
      const refund = plain(await this.model('paymentRefunds').findOne({ where: { id: refundId }, lock: transaction.LOCK.UPDATE, transaction }));
      if (!refund || refund.status === 'succeeded') {
        await transaction.commit();
        return;
      }
      const original = plain(await this.repo('payments').findOne({ filterByTk: refund.paymentId, transaction }));
      const row = await this.repo('payments').create({
        values: {
          customerId: refund.customerId, appointmentId: refund.appointmentId, amount: -Number(fromCents(Number(refund.amountCents))), currency: refund.currency,
          status: 'refunded', paymentDate: new Date(), paymentMethod: original?.paymentMethod || null, paymentType: 'refund',
          paymentProvider: refund.provider === 'stripe' ? 'stripe' : 'manual', providerRefundId, refundOfPaymentId: refund.paymentId,
          transactionReference: providerRefundId, notes: `Refund: ${refund.reason}`,
          customerMembershipId: original?.customerMembershipId ?? null, packagePurchaseId: original?.packagePurchaseId ?? null,
        },
        transaction,
      });
      packagePurchaseId = original?.packagePurchaseId ?? null;
      await this.model('paymentRefunds').update({ status: 'succeeded', completedAt: new Date(), refundPaymentId: row.get('id') }, { where: { id: refund.id }, transaction });
      await this.refreshAppointmentStatus(refund.appointmentId, transaction);
      await this.audit('refund_completed', null, { paymentId: refund.paymentId, appointmentId: refund.appointmentId, refundId: refund.id }, { amountCents: Number(refund.amountCents) }, transaction);
      await transaction.commit();
      // Owner rule: once a package's payment is refunded (any amount), its unused credits are removed.
      if (packagePurchaseId) await this.packages.onPackageRefunded(packagePurchaseId);
    } catch (error: any) {
      await transaction.rollback();
      if (error?.name === 'SequelizeUniqueConstraintError') return; // recorded by a concurrent event
      throw error;
    }
  }

  // ------------------------------------------------------------------ cancellations

  /** Called when an appointment is cancelled: stop open checkouts; paid money goes to management review. */
  async onAppointmentCancelled(appointmentId: any, by: string) {
    await this.packages.onAppointmentCancelled(appointmentId).catch((error: any) => this.app.logger.warn('payments: could not give package credits back', { appointmentId, error: error?.message }));
    const open = (await this.repo('paymentAttempts').find({ filter: { appointmentId, status: { $in: ['created', 'open'] } } })).map(plain);
    for (const a of open) await this.cancelAttempt(a, `appointment cancelled (${by})`).catch(() => undefined);
    const { summary } = await this.appointmentSummary(appointmentId);
    await this.refreshAppointmentStatus(appointmentId);
    if (summary.netCents > 0) {
      await this.notifyFinance(`cancel-refund-review:${appointmentId}`, 'Paid appointment cancelled: refund decision needed',
        `Appointment #${appointmentId} was cancelled (${by}) with ${formatCents(summary.netCents)} paid. No refund was issued automatically; review it on the appointment's payments.`);
    }
  }

  // ------------------------------------------------------------------ reconciliation sweep

  /** Runs every minute: settles attempts whose hold time has passed, and retries pending refunds. Bounded. */
  async sweep() {
    if (this.sweeping || !this.provider()) return;
    this.sweeping = true;
    try {
      const due = (await this.repo('paymentAttempts').find({ filter: { status: { $in: ['created', 'open'] }, expiresAt: { $lt: new Date(Date.now() - 60_000) } }, sort: ['expiresAt'], limit: 20 })).map(plain);
      for (const a of due) {
        try {
          if (!a.providerCheckoutId) {
            await this.releaseAttempt(a.id, 'failed', 'no checkout session');
            continue;
          }
          const state = await this.provider()!.retrieveCheckoutSession(a.providerCheckoutId);
          if (a.purpose === MEMBERSHIP_PURPOSE) {
            // Membership links: finished on Stripe = complete (a switch with a later first charge has nothing to pay now).
            if (state.status === 'complete') await this.memberships.onCheckoutComplete(state);
            else {
              if (state.status === 'open') await this.provider()!.expireCheckoutSession(a.providerCheckoutId).catch(() => undefined);
              await this.releaseAttempt(a.id, 'expired', 'membership link expired');
            }
            continue;
          }
          const outcome = checkoutOutcome({ status: state.status, payment_status: state.paymentStatus });
          if (outcome === 'paid') await this.confirmFromSession(state);
          else {
            if (outcome === 'open') await this.provider()!.expireCheckoutSession(a.providerCheckoutId).catch(() => undefined);
            const again = await this.provider()!.retrieveCheckoutSession(a.providerCheckoutId);
            if (checkoutOutcome({ status: again.status, payment_status: again.paymentStatus }) === 'paid') await this.confirmFromSession(again);
            else await this.releaseAttempt(a.id, 'expired', 'hold time ended');
          }
        } catch (error: any) {
          const failures = Number(a.syncFailures || 0) + 1;
          await this.model('paymentAttempts').update({ syncFailures: failures, lastError: String(error?.message || 'error').slice(0, 250) }, { where: { id: a.id } });
          if (failures === 10) await this.notifyFinance(`sync-failed:${a.id}`, 'Payment could not be checked', `Payment attempt #${a.id} (appointment #${a.appointmentId}) could not be checked with Stripe after several tries. Its time slot stays held until it can be verified.`);
        }
      }
      // Open links that may have been paid while Stripe's webhook was missed (server down, `stripe listen` stopped):
      // ask Stripe every 5 minutes instead of waiting for the link to expire (24 hours for membership/package links).
      const unsure = (await this.repo('paymentAttempts').find({
        filter: { status: { $in: ['created', 'open'] }, providerCheckoutId: { $ne: null }, createdAt: { $lt: new Date(Date.now() - 2 * 60_000) }, expiresAt: { $gte: new Date(Date.now() - 60_000) } },
        sort: ['createdAt'],
        limit: 50,
      })).map(plain).filter((a: any) => !a.checkedAt || new Date(a.checkedAt).getTime() < Date.now() - 5 * 60_000).slice(0, 10);
      for (const a of unsure) {
        try {
          await this.model('paymentAttempts').update({ checkedAt: new Date() }, { where: { id: a.id }, hooks: false });
          const state = await this.provider()!.retrieveCheckoutSession(a.providerCheckoutId);
          if (state.status !== 'complete') continue;
          if (a.purpose === MEMBERSHIP_PURPOSE) await this.memberships.onCheckoutComplete(state);
          else if (checkoutOutcome({ status: state.status, payment_status: state.paymentStatus }) === 'paid') await this.confirmFromSession(state);
        } catch (error: any) {
          this.app.logger.warn('payments: open link check failed', { attemptId: a.id, error: error?.message });
        }
      }
      const pending = (await this.repo('paymentRefunds').find({ filter: { status: 'pending', provider: 'stripe', providerRefundId: { $ne: null }, createdAt: { $lt: new Date(Date.now() - 5 * 60_000) } }, limit: 20 })).map(plain);
      for (const r of pending) await this.syncRefund(r.providerRefundId).catch(() => undefined);
      // Stripe fees are often not available yet when a payment is recorded: look again for a week.
      const noFee = (await this.repo('payments').find({
        filter: { paymentProvider: 'stripe', status: 'paid', processingFee: { $eq: null }, providerPaymentIntentId: { $ne: null }, createdAt: { $lt: new Date(Date.now() - 2 * 60_000), $gte: new Date(Date.now() - 7 * 86400000) } },
        limit: 10,
      })).map(plain);
      for (const p of noFee) await this.enrichPayment(p.id, p.providerPaymentIntentId).catch(() => undefined);
      await this.packages.expireDue().catch(() => undefined);
      await this.readers.sweepOpen().catch(() => undefined);
    } finally {
      this.sweeping = false;
    }
  }

  // ------------------------------------------------------------------ settings (Admin / Manager)

  /**
   * Payments management page (Admin / Manager): payments and refunds in a date range, filtered and searched, with
   * totals over the whole result and the items that need attention. `exportAll` returns up to 5,000 rows for CSV.
   */
  /**
   * Statistics → Earnings → Revenue breakdown (Admin and Manager). The range is a preset or business dates; the salon
   * time zone and currency come from system settings. Amounts and counts only, no customer details.
   */
  async revenue(ctx: any, input: any) {
    const actor = this.actor(ctx);
    this.requireRole(actor, FINANCE_ROLES, 'Only Admin and Manager can see the revenue breakdown.');
    const settings: any = plain(await this.repo('systemSettings').findOne({}).catch(() => null)) || {};
    const tz = validTimeZone(settings?.options?.bwBusinessHours?.timeZone) || 'America/Chicago';
    const currency = /^[A-Z]{3}$/.test(String(settings?.options?.bwStatistics?.currency || '')) ? settings.options.bwStatistics.currency : 'USD';
    const today = ymdIn(Date.now(), tz);
    let range: { start: string; end: string };
    try {
      range = resolveRange(input, today);
    } catch (error: any) {
      if (error instanceof RangeError_) throw new PaymentError('query', error.message, 422);
      throw error;
    }
    const from = startOfDay(range.start, tz);
    const to = startOfDay(addDaysYmd(range.end, 1), tz);
    const fields = ['id', 'status', 'amount', 'paymentType', 'paymentMethod', 'paymentProvider', 'paymentDate', 'createdAt', 'appointmentId', 'customerMembershipId', 'packagePurchaseId', 'refundOfPaymentId', 'processingFee'];
    const rows = (await this.repo('payments').find({ filter: { paymentDate: { $gte: from.toISOString(), $lt: to.toISOString() } }, fields, limit: 50000 })).map(plain);
    const refIds = Array.from(new Set(rows.map((r: any) => r.refundOfPaymentId).filter((v: any) => v !== null && v !== undefined && v !== '').map(String)));
    const originals = new Map<string, any>();
    if (refIds.length) {
      for (const o of (await this.repo('payments').find({ filter: { id: { $in: refIds } }, fields })).map(plain)) originals.set(String(o.id), o);
    }
    return { ...range, today, timeZone: tz, currency, ...breakdown(rows, originals, { from, to, tz }) };
  }

  async report(ctx: any, input: any) {
    const actor = this.actor(ctx);
    this.requireRole(actor, FINANCE_ROLES, 'Only Admin and Manager can see the payments report.');
    let q;
    try {
      q = parseReportQuery(input, { maxPageSize: input?.exportAll ? 5000 : 100 });
    } catch (error: any) {
      if (error instanceof ReportQueryError) throw new PaymentError('query', error.message, 422);
      throw error;
    }
    const filter: any = { paymentDate: { $gte: q.from.toISOString(), $lt: q.to.toISOString() } };
    if (q.status) filter.status = q.status;
    if (q.method) filter.paymentMethod = q.method;
    const raw = (await this.repo('payments').find({ filter, sort: ['-paymentDate', '-id'], limit: 20000 })).map(plain);
    const customerIds = Array.from(new Set(raw.map((p: any) => p.customerId).filter((v: any) => v !== null && v !== undefined)));
    const customers = customerIds.length
      ? (await this.repo('customers').find({ filter: { id: { $in: customerIds } }, fields: ['id', 'firstName', 'lastName', 'email', 'phone'] })).map(plain)
      : [];
    const byId = new Map(customers.map((c: any) => [String(c.id), c]));
    const nameOf = (id: any) => {
      const c: any = byId.get(String(id));
      return c ? [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'Customer' : '';
    };
    const needle = q.search.toLowerCase();
    const digits = q.search.replace(/\D/g, '');
    const contactMatch = (row: any) => {
      const c: any = byId.get(String(row.customerId));
      if (!c) return false;
      if (needle && String(c.email || '').toLowerCase().includes(needle)) return true;
      return digits.length >= 4 && String(c.phone || '').replace(/\D/g, '').includes(digits);
    };
    const rows = filterRows(raw.map((p: any) => toReportRow(p, nameOf(p.customerId))), q, contactMatch);
    const totals = totalsOf(rows);
    const page = pageOf(rows, q.page, q.pageSize);

    // What can still be refunded on the listed payments (pending refunds count against it).
    const paidIds = page.rows.filter((r) => r.status === 'paid' && r.amountCents > 0 && r.type !== 'refund').map((r) => r.id);
    const refunds = paidIds.length ? (await this.repo('paymentRefunds').find({ filter: { paymentId: { $in: paidIds } } })).map(plain) : [];
    const refundsOf = (id: string) => refunds.filter((r: any) => String(r.paymentId) === id);
    // A payment under an open or lost dispute cannot be refunded (Stripe refuses it; a lost one was already returned).
    const disputed = paidIds.length ? (await this.repo('paymentDisputes').find({ filter: { paymentId: { $in: paidIds } }, sort: ['-openedAt'] })).map(plain) : [];
    const disputeOf = (id: string) => disputed.find((d: any) => String(d.paymentId) === id) || null;
    const listed = page.rows.map((r) => {
      const own = refundsOf(r.id);
      const held = own.filter((x: any) => x.status === 'pending' || x.status === 'succeeded').reduce((a: number, x: any) => a + Number(x.amountCents || 0), 0);
      const d: any = disputeOf(r.id);
      const blocked = !!d && (DISPUTE_OPEN.includes(d.status) || d.status === 'lost');
      return {
        ...r,
        dispute: d ? { status: d.status, label: DISPUTE_LABELS[d.status] || d.status, blocksRefund: blocked } : null,
        refundableCents: !blocked && r.status === 'paid' && r.amountCents > 0 && r.type !== 'refund' ? Math.max(0, r.amountCents - held) : 0,
        refunds: own.map((x: any) => ({ id: String(x.id), amountCents: Number(x.amountCents), status: x.status, reason: x.reason, stillOwed: x.stillOwed !== false, at: x.createdAt })),
      };
    });

    // Needs attention (independent of the filters): refunds waiting for Stripe or failed, paid bookings in exception.
    const since = new Date(Date.now() - 30 * 86400000);
    const pendingRefunds = (await this.repo('paymentRefunds').find({ filter: { status: 'pending' } })).map(plain);
    const failedRefunds = (await this.repo('paymentRefunds').find({ filter: { status: 'failed' } })).map(plain).filter((r: any) => !r.createdAt || new Date(r.createdAt) >= since);
    const exceptions = (await this.repo('paymentAttempts').find({ filter: { status: 'exception' } })).map(plain);
    const attention = [
      ...pendingRefunds.map((r: any) => ({ kind: 'refund_pending', id: String(r.id), paymentId: String(r.paymentId), appointmentId: r.appointmentId ? String(r.appointmentId) : null, amountCents: Number(r.amountCents), at: r.createdAt, text: 'Refund waiting for Stripe confirmation' })),
      ...failedRefunds.map((r: any) => ({ kind: 'refund_failed', id: String(r.id), paymentId: String(r.paymentId), appointmentId: r.appointmentId ? String(r.appointmentId) : null, amountCents: Number(r.amountCents), at: r.createdAt, text: `Refund failed${r.failureReason ? `: ${String(r.failureReason).slice(0, 120)}` : ''}` })),
      ...exceptions.map((a: any) => ({ kind: 'payment_exception', id: String(a.id), paymentId: a.paymentId ? String(a.paymentId) : null, appointmentId: a.appointmentId ? String(a.appointmentId) : null, amountCents: Number(a.amountCents), at: a.resolvedAt || a.createdAt, text: `Paid booking needs attention${a.exceptionReason ? `: ${String(a.exceptionReason).slice(0, 120)}` : ''}` })),
    ];

    return {
      range: { from: q.from.toISOString(), to: q.to.toISOString() },
      totals,
      // `items`, not `rows`: NocoBase's response wrapper treats a body with `rows` as a paged list and rewrites it.
      items: listed,
      page: page.page,
      pages: page.pages,
      total: page.total,
      pageSize: q.pageSize,
      attention,
      currency: (await this.settings()).currency,
      canRefund: true,
    };
  }

  async getSettings(ctx: any) {
    this.requireRole(this.actor(ctx), FINANCE_ROLES);
    return { settings: await this.settings(), provider: this.publicConfig(), canEdit: true };
  }

  async updateSettings(ctx: any, input: any) {
    const actor = this.actor(ctx);
    this.requireRole(actor, FINANCE_ROLES, 'Only Admin and Manager can change payment settings.');
    const row = await this.settingsRow();
    const before = readPaymentSettings(row);
    const allowed = ['onlinePaymentsEnabled', 'allowPayInFull', 'allowDeposit', 'allowPayAtStudio', 'depositType', 'depositFixedCents', 'depositPercentBasisPoints', 'depositMinCents', 'depositMaxCents', 'reservationMinutes', 'paymentLinksEnabled', 'cashEnabled', 'policyText'];
    const values: any = {};
    for (const k of allowed) if (input && k in input) values[k] = input[k];
    const next = readPaymentSettings({ ...row, ...values });
    for (const k of Object.keys(values)) if ((next as any)[k] !== values[k] && !(values[k] === '' && (next as any)[k] === null)) throw new PaymentError('invalid', `Invalid value for ${k}.`, 422);
    const errors = validateSettings(next);
    if (errors.length) throw new PaymentError('invalid', errors.join(' '), 422);
    if (next.onlinePaymentsEnabled && !before.onlinePaymentsEnabled && !this.onlineAvailable()) throw new PaymentError('not_configured', 'Stripe is not configured on the server, so online payments cannot be switched on.', 422);
    await this.repo('paymentSettings').update({ filterByTk: row.id, values: { ...values, updatedByUserId: actor.id } });
    const changed = Object.keys(values).filter((k) => (before as any)[k] !== (next as any)[k]);
    if (changed.length) await this.audit('settings_changed', actor, {}, { changed, before: Object.fromEntries(changed.map((k) => [k, (before as any)[k]])), after: Object.fromEntries(changed.map((k) => [k, (next as any)[k]])) });
    return this.getSettings(ctx);
  }
}
