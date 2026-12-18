// Memberships on Stripe Billing.
//
// Decisions (owner, 2026-12-10):
// - Sign-up: the desk picks a plan in the customer's profile and gets a secure Stripe link; the customer enters
//   their card and agrees to monthly billing on Stripe's page. No public sign-up page.
// - Cancelling: no further charges; benefits continue until the end of the month already paid (Stripe
//   cancel_at_period_end). No refund.
// - Failed monthly charge: Stripe retries (Dashboard → Billing → Revenue recovery; set "if all retries fail" to
//   cancel the subscription). Meanwhile the membership is paused; a successful retry makes it active again; after
//   the last failed retry Stripe cancels it and the membership is cancelled.
// - Existing members set up by hand stay manual (paid at the desk). Staff can send one a link to switch; if they
//   have paid up to a future renewal date, the first Stripe charge is on that date (no double charge).
//
// Money: every paid invoice is one `payments` row (paymentType membership, provider stripe), linked to the
// customer membership; the same refund flow as other card payments applies. Card data never reaches the CRM.

import type { Application } from '@nocobase/server';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { formatCents, fromCents, toCents } from './money';
import type { ProviderSubscription } from './provider';

const plain = (row: any) => (row?.get ? row.get({ plain: true }) : row);
const SALON_TZ = process.env.SALON_TIME_ZONE || 'America/Chicago';
export const MEMBERSHIP_PURPOSE = 'membership_signup';
const LINK_HOURS = 24;

/** YYYY-MM-DD in the salon's time zone (customerMemberships dates are date-only). */
export function salonDate(unixSeconds: number | null | undefined, tz = SALON_TZ): string | null {
  if (!unixSeconds) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(unixSeconds * 1000));
}

/** CRM membership status for a Stripe subscription status (owner rule: unpaid / retrying = paused). */
export function membershipStatusFor(subStatus: string): 'active' | 'paused' | 'cancelled' {
  if (subStatus === 'active' || subStatus === 'trialing') return 'active';
  if (subStatus === 'canceled' || subStatus === 'incomplete_expired') return 'cancelled';
  return 'paused'; // past_due, unpaid, paused, incomplete
}

/** First charge date when a manual member switches: their paid-through renewal date, if it is far enough ahead. */
export const PORTAL_PATH = '/api/membership/portal';
export const PORTAL_DAYS = 7;
export const portalHash = (token: string) => createHash('sha256').update(String(token)).digest('hex');

export function trialEndFor(renewalDate: string | null | undefined, now = new Date()): Date | null {
  if (!renewalDate || !/^\d{4}-\d{2}-\d{2}$/.test(renewalDate)) return null;
  const end = new Date(`${renewalDate}T12:00:00Z`); // midday UTC: the same calendar day in Chicago
  return end.getTime() - now.getTime() >= 48 * 3600 * 1000 ? end : null; // Stripe needs a trial end comfortably in the future
}

type Svc = {
  provider(): any;
  config: { mode: string; publicBaseUrl: string };
  actor(ctx: any): { id: number | null; label: string; roles: string[] };
  requireRole(actor: any, allowed: string[], message?: string): void;
  audit(action: string, actor: any, refs: any, details?: any, transaction?: any): Promise<void>;
  notifyFinance(key: string, title: string, content: string, url?: string): Promise<void>;
  enrichPayment(paymentId: any, paymentIntentId: string | null): Promise<void>;
  settings(): Promise<{ currency: string }>;
};

export class MembershipBilling {
  // Stripe sends checkout.session.completed, customer.subscription.created and invoice.paid at the same moment; the
  // server handles them in parallel. One membership per subscription (and one payment per invoice) is guaranteed by
  // running the "find or create" for the same subscription / invoice one at a time in this process.
  private readonly locks = new Map<string, Promise<any>>();

  private async serial<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) || Promise.resolve();
    const next = previous.catch(() => undefined).then(run);
    const tail = next.catch(() => undefined);
    this.locks.set(key, tail);
    try {
      return await next;
    } finally {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  constructor(
    private readonly app: Application,
    private readonly svc: Svc,
    private readonly roles: { desk: string[]; finance: string[] },
    private readonly fail: (code: string, message: string, status?: number) => Error,
  ) {}

  private repo(name: string): any {
    return (this.app.db as any).getRepository(name);
  }
  private model(name: string): any {
    return (this.app.db as any).getModel(name);
  }

  // ---------------------------------------------------------------- desk actions

  /** Customer profile panel: plans, this customer's memberships, open sign-up links. */
  async summary(ctx: any, customerId: any) {
    const actor = this.svc.actor(ctx);
    this.svc.requireRole(actor, this.roles.desk);
    if (!customerId) throw this.fail('request', 'Customer missing.', 400);
    const customer = plain(await this.repo('customers').findOne({ filterByTk: customerId, fields: ['id', 'firstName', 'lastName', 'email'] }));
    if (!customer) throw this.fail('not_found', 'Customer not found.', 404);
    const plans = (await this.repo('memberships').find({ sort: ['monthlyPrice'] })).map(plain);
    const rows = (await this.repo('customerMemberships').find({ filter: { customerId: customer.id }, sort: ['-createdAt'] })).map(plain);
    const links = (await this.repo('paymentAttempts').find({ filter: { customerId: customer.id, purpose: MEMBERSHIP_PURPOSE, status: { $in: ['created', 'open'] } } })).map(plain);
    const planName = (id: any) => plans.find((p: any) => String(p.id) === String(id))?.name || 'Membership';
    const online = !!this.svc.provider();
    return {
      customerId: String(customer.id),
      hasEmail: !!customer.email,
      online,
      plans: plans.filter((p: any) => p.active).map((p: any) => ({ id: String(p.id), name: p.name, monthlyCents: toCents(String(p.monthlyPrice ?? 0)), description: p.description || '' })),
      memberships: rows.map((m: any) => ({
        id: String(m.id),
        planId: m.membershipId ? String(m.membershipId) : null,
        plan: planName(m.membershipId),
        status: m.status,
        billing: m.billingMode === 'stripe' ? 'stripe' : 'manual',
        startDate: m.startDate || null,
        renewalDate: m.renewalDate || null,
        endDate: m.endDate || null,
        cancelAtPeriodEnd: !!m.cancelAtPeriodEnd,
        paymentProblem: m.billingMode === 'stripe' && m.status === 'paused' && !!m.lastPaymentFailedAt,
        lastPaymentFailedAt: m.lastPaymentFailedAt || null,
      })),
      openLinks: links.map((a: any) => ({ id: String(a.id), plan: planName(a.membershipPlanId), amountCents: Number(a.amountCents), expiresAt: a.expiresAt, url: a.checkoutUrl })),
    };
  }

  // ---------- customer portal ----------

  /**
   * A 7-day link the desk sends to a member billed by Stripe. It opens Stripe's customer portal (update card,
   * receipts, cancel at the end of the paid month, switch plans). Only a hash of the token is stored; a new link
   * replaces the previous one. No customer account is created.
   */
  async portalLink(ctx: any, input: any) {
    const actor = this.svc.actor(ctx);
    this.svc.requireRole(actor, this.roles.desk);
    if (!this.svc.provider()) throw this.fail('not_configured', 'Stripe is not configured.', 503);
    const m = plain(await this.repo('customerMemberships').findOne({ filterByTk: input?.customerMembershipId }));
    if (!m) throw this.fail('not_found', 'Membership not found.', 404);
    if (m.billingMode !== 'stripe' || !m.providerCustomerId) throw this.fail('not_stripe', 'Only memberships billed automatically by Stripe have a customer portal.', 409);
    if (m.status === 'cancelled' || m.status === 'expired') throw this.fail('ended', 'This membership has ended.', 409);
    const token = randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + PORTAL_DAYS * 86400000);
    await this.repo('customerMemberships').update({ filterByTk: m.id, values: { portalTokenHash: portalHash(token), portalTokenExpiresAt: expiresAt } });
    await this.svc.audit('membership_portal_link', actor, {}, { customerMembershipId: String(m.id), expiresAt: expiresAt.toISOString() });
    return { url: `${this.svc.config.publicBaseUrl}${PORTAL_PATH}?token=${token}`, expiresAt: expiresAt.toISOString() };
  }

  /** The public link: checks the token and returns a fresh Stripe portal session URL. */
  async openPortal(token: string): Promise<{ url?: string; error?: string }> {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(String(token || ''))) return { error: 'This link is not valid.' };
    const m = plain(await this.repo('customerMemberships').findOne({ filter: { portalTokenHash: portalHash(token) } }));
    if (!m) return { error: 'This link is not valid or was replaced by a newer one. Please ask the salon for a new link.' };
    if (!m.portalTokenExpiresAt || new Date(m.portalTokenExpiresAt).getTime() < Date.now()) return { error: 'This link has expired. Please ask the salon for a new link.' };
    if (m.billingMode !== 'stripe' || !m.providerCustomerId) return { error: 'This membership is not billed online.' };
    const provider = this.svc.provider();
    if (!provider) return { error: 'Online membership management is not available right now.' };
    // Every active plan the customer may switch to (each gets its Stripe price if it has none yet).
    const currency = (await this.svc.settings()).currency;
    const plans = [];
    for (const plan of (await this.repo('memberships').find({ filter: { active: true } })).map(plain)) {
      const amountCents = toCents(String(plan.monthlyPrice ?? 0));
      if (amountCents <= 0) continue;
      const { productId, priceId } = await provider.ensureMonthlyPrice({ planId: String(plan.id), name: `BeautyWithin ${plan.name}`, amountCents, currency, productId: plan.providerProductId, priceId: plan.providerPriceId });
      if (productId !== plan.providerProductId || priceId !== plan.providerPriceId) {
        await this.model('memberships').update({ providerProductId: productId, providerPriceId: priceId }, { where: { id: plan.id }, hooks: false });
      }
      plans.push({ productId, priceId });
    }
    const configurationId = await provider.ensurePortalConfiguration({ key: 'bw-crm-portal-v1', headline: 'Manage your BeautyWithin membership', plans });
    const url = await provider.createPortalSession({ customerId: m.providerCustomerId, configurationId, returnUrl: `${this.svc.config.publicBaseUrl}/booking/paid?portal=1` });
    await this.svc.audit('membership_portal_opened', null, {}, { customerMembershipId: String(m.id) });
    return { url };
  }

  /** Stripe sign-up link for a plan (valid 24 h). Replaces this customer's older open links. */
  async createLink(ctx: any, input: any) {
    const actor = this.svc.actor(ctx);
    this.svc.requireRole(actor, this.roles.desk);
    const provider = this.svc.provider();
    if (!provider) throw this.fail('not_configured', 'Stripe is not configured, so membership billing links are not available.', 503);
    const customer = plain(await this.repo('customers').findOne({ filterByTk: input?.customerId, fields: ['id', 'firstName', 'lastName', 'email'] }));
    if (!customer) throw this.fail('not_found', 'Customer not found.', 404);
    const plan = plain(await this.repo('memberships').findOne({ filterByTk: input?.membershipId }));
    if (!plan || !plan.active) throw this.fail('plan', 'Choose an active membership plan.', 422);
    const amountCents = toCents(String(plan.monthlyPrice ?? 0));
    if (amountCents <= 0) throw this.fail('plan', 'This plan has no monthly price.', 422);

    const current = (await this.repo('customerMemberships').find({ filter: { customerId: customer.id, status: { $in: ['active', 'paused'] } } })).map(plain);
    if (current.some((m: any) => m.billingMode === 'stripe')) {
      throw this.fail('already_billed', 'This customer already has a membership billed by Stripe. Cancel it first to change plans.', 409);
    }
    // A manual member switching: convert their membership; first charge on their paid-through date.
    const switching = current.find((m: any) => m.billingMode !== 'stripe') || null;
    const trialEnd = switching ? trialEndFor(switching.renewalDate) : null;

    const { productId, priceId } = await provider.ensureMonthlyPrice({ planId: String(plan.id), name: `BeautyWithin ${plan.name}`, amountCents, currency: (await this.svc.settings()).currency, productId: plan.providerProductId, priceId: plan.providerPriceId });
    if (productId !== plan.providerProductId || priceId !== plan.providerPriceId) {
      await this.model('memberships').update({ providerProductId: productId, providerPriceId: priceId }, { where: { id: plan.id }, hooks: false });
    }

    for (const old of (await this.repo('paymentAttempts').find({ filter: { customerId: customer.id, purpose: MEMBERSHIP_PURPOSE, status: { $in: ['created', 'open'] } } })).map(plain)) {
      if (old.providerCheckoutId) await provider.expireCheckoutSession(old.providerCheckoutId).catch(() => undefined);
      await this.model('paymentAttempts').update({ status: 'cancelled', resolvedAt: new Date(), lastError: 'replaced by a new membership link' }, { where: { id: old.id } });
    }

    const expiresAt = new Date(Date.now() + LINK_HOURS * 3600 * 1000);
    const attempt = plain(await this.repo('paymentAttempts').create({
      values: {
        purpose: MEMBERSHIP_PURPOSE, source: 'membership_link', status: 'created', amountCents, currency: (await this.svc.settings()).currency,
        appointmentId: null, customerId: customer.id, holdsAppointment: false, idempotencyKey: `mlink-${randomUUID()}`, expiresAt, createdByUserId: actor.id,
        membershipPlanId: plan.id, convertsMembershipId: switching ? switching.id : null,
      },
    }));
    const base = this.svc.config.publicBaseUrl;
    try {
      const checkout = await provider.createSubscriptionCheckout({
        priceId,
        customerEmail: customer.email || null,
        metadata: { attemptId: String(attempt.id), customerId: String(customer.id), membershipId: String(plan.id), purpose: MEMBERSHIP_PURPOSE, ...(switching ? { convertsMembershipId: String(switching.id) } : {}) },
        trialEnd,
        successUrl: `${base}/booking/paid?membership=1`,
        cancelUrl: `${base}/booking/paid?membership=1&cancelled=1`,
        expiresAt,
        idempotencyKey: `mcheckout-${attempt.id}`,
      });
      await this.model('paymentAttempts').update({ status: 'open', providerCheckoutId: checkout.id, checkoutUrl: checkout.url }, { where: { id: attempt.id } });
      await this.svc.audit('membership_link_created', actor, { attemptId: attempt.id }, { customerId: String(customer.id), planId: String(plan.id), amountCents, firstChargeOn: trialEnd ? trialEnd.toISOString().slice(0, 10) : 'today' });
      return { attemptId: String(attempt.id), url: checkout.url, expiresAt, plan: plan.name, amountCents, firstChargeOn: trialEnd ? switching.renewalDate : null };
    } catch (error: any) {
      await this.model('paymentAttempts').update({ status: 'failed', lastError: String(error?.message || 'checkout failed').slice(0, 250), resolvedAt: new Date() }, { where: { id: attempt.id } });
      (this.app.logger as any).warn('payments: membership checkout creation failed', { attemptId: attempt.id, error: error?.type || 'error', code: error?.code || null, param: error?.param || null });
      throw this.fail('provider', 'The membership link could not be created. Please try again.', 502);
    }
  }

  /** Stop at the end of the paid month (owner rule), or undo that before it happens. Desk roles. */
  async setCancel(ctx: any, input: any, cancel: boolean) {
    const actor = this.svc.actor(ctx);
    this.svc.requireRole(actor, this.roles.desk);
    const m = plain(await this.repo('customerMemberships').findOne({ filterByTk: input?.customerMembershipId }));
    if (!m) throw this.fail('not_found', 'Membership not found.', 404);
    if (m.billingMode !== 'stripe' || !m.providerSubscriptionId) throw this.fail('manual', 'This membership is not billed by Stripe; change it in the membership record.', 409);
    if (m.status === 'cancelled' || m.status === 'expired') throw this.fail('ended', 'This membership has already ended.', 409);
    const provider = this.svc.provider();
    if (!provider) throw this.fail('not_configured', 'Stripe is not available right now. Nothing was changed.', 503);
    const sub = await provider.setCancelAtPeriodEnd(m.providerSubscriptionId, cancel);
    await this.applySubscription(sub);
    await this.svc.audit(cancel ? 'membership_cancel_requested' : 'membership_cancel_undone', actor, {}, { customerMembershipId: String(m.id), subscriptionId: m.providerSubscriptionId, endsOn: salonDate(sub.currentPeriodEnd) });
    return { customerMembershipId: String(m.id), cancelAtPeriodEnd: sub.cancelAtPeriodEnd, endsOn: sub.cancelAtPeriodEnd ? salonDate(sub.currentPeriodEnd) : null };
  }

  // ---------------------------------------------------------------- Stripe events

  /** Checkout finished (card saved / first invoice paid): create or convert the membership. */
  async onCheckoutComplete(state: { id: string; status: string | null; subscriptionId?: string | null; livemode: boolean; metadata: Record<string, string> }) {
    if (state.status !== 'complete' || !state.subscriptionId) return { recorded: false, reason: 'not_complete' };
    if (state.livemode !== (this.svc.config.mode === 'live')) return { recorded: false, reason: 'environment' };
    const m = await this.ensureMembership(state.subscriptionId);
    // If Stripe's invoice.paid message was missed, record the first month here (onInvoicePaid records an invoice once).
    if (m) {
      const sub = await this.svc.provider().retrieveSubscription(state.subscriptionId);
      if (sub?.latestInvoiceId) await this.onInvoicePaid(sub.latestInvoiceId).catch(() => undefined);
    }
    return { recorded: !!m, customerMembershipId: m ? String(m.id) : null };
  }

  /** The membership for a subscription, created from its metadata the first time (webhooks can arrive in any order). */
  async ensureMembership(subscriptionId: string) {
    return this.serial(`sub:${subscriptionId}`, () => this.findOrCreateMembership(subscriptionId));
  }

  private async findOrCreateMembership(subscriptionId: string) {
    const existing = plain(await this.repo('customerMemberships').findOne({ filter: { providerSubscriptionId: subscriptionId } }));
    if (existing) return existing;
    const provider = this.svc.provider();
    const sub: ProviderSubscription = await provider.retrieveSubscription(subscriptionId);
    const meta = sub.metadata || {};
    if (meta.purpose !== MEMBERSHIP_PURPOSE || !meta.attemptId) return null; // not created by the CRM
    const attempt = plain(await this.repo('paymentAttempts').findOne({ filterByTk: meta.attemptId }));
    if (!attempt) {
      await this.svc.notifyFinance(`unknown-subscription:${sub.id}`, 'Membership subscription needs review', `Stripe reported a membership subscription (${sub.id}) that does not match any membership link. Check it in the Stripe Dashboard.`);
      return null;
    }
    const values: any = {
      customerId: attempt.customerId,
      membershipId: attempt.membershipPlanId,
      status: membershipStatusFor(sub.status),
      billingMode: 'stripe',
      providerSubscriptionId: sub.id,
      providerCustomerId: sub.customerId,
      billingStatus: sub.status,
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
      currentPeriodEnd: sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd * 1000) : null,
      renewalDate: salonDate(sub.currentPeriodEnd),
    };
    let row: any;
    const convert = attempt.convertsMembershipId ? plain(await this.repo('customerMemberships').findOne({ filterByTk: attempt.convertsMembershipId })) : null;
    try {
      if (convert && String(convert.membershipId) === String(attempt.membershipPlanId) && ['active', 'paused'].includes(convert.status)) {
        // Same plan: the manual membership becomes the Stripe-billed one (history kept).
        await this.repo('customerMemberships').update({ filterByTk: convert.id, values: { ...values, notes: [convert.notes, 'Switched to automatic billing (Stripe).'].filter(Boolean).join('\n') } });
        row = plain(await this.repo('customerMemberships').findOne({ filterByTk: convert.id }));
      } else {
        if (convert && ['active', 'paused'].includes(convert.status)) {
          await this.repo('customerMemberships').update({ filterByTk: convert.id, values: { status: 'cancelled', endDate: salonDate(Math.floor(Date.now() / 1000)), notes: [convert.notes, 'Replaced by a new plan billed by Stripe.'].filter(Boolean).join('\n') } });
        }
        row = plain(await this.repo('customerMemberships').create({ values: { ...values, startDate: salonDate(sub.currentPeriodStart || Math.floor(Date.now() / 1000)), startTime: new Date(), notes: 'Billed monthly by Stripe.' } }));
      }
    } catch (error: any) {
      // A concurrent event created it (unique providerSubscriptionId).
      if (error?.name === 'SequelizeUniqueConstraintError') return plain(await this.repo('customerMemberships').findOne({ filter: { providerSubscriptionId: sub.id } }));
      throw error;
    }
    await this.model('paymentAttempts').update({ status: 'succeeded', resolvedAt: new Date() }, { where: { id: attempt.id } });
    await this.svc.audit('membership_started', null, { attemptId: attempt.id }, { customerMembershipId: String(row.id), subscriptionId: sub.id, converted: !!(convert && String(convert.id) === String(row.id)) });
    return row;
  }

  /** Mirrors the subscription onto the membership (status, renewal date, pending cancellation, end). */
  async applySubscription(sub: ProviderSubscription) {
    const m = plain(await this.repo('customerMemberships').findOne({ filter: { providerSubscriptionId: sub.id } }));
    if (!m) return null;
    const status = membershipStatusFor(sub.status);
    const values: any = {
      billingStatus: sub.status,
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
      currentPeriodEnd: sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd * 1000) : m.currentPeriodEnd,
      renewalDate: status === 'cancelled' ? null : salonDate(sub.currentPeriodEnd) || m.renewalDate,
      status: m.status === 'expired' ? 'expired' : status,
    };
    if (status === 'cancelled') values.endDate = salonDate(sub.endedAt || Math.floor(Date.now() / 1000));
    if (status === 'active') values.lastPaymentFailedAt = null;
    // A plan switch (customer portal): follow the subscription's price to the CRM plan.
    if (sub.priceId) {
      const plan = plain(await this.repo('memberships').findOne({ filter: { providerPriceId: sub.priceId } }));
      if (plan && String(plan.id) !== String(m.membershipId)) {
        values.membershipId = plan.id;
        await this.svc.audit('membership_plan_changed', null, {}, { customerMembershipId: String(m.id), fromPlanId: String(m.membershipId), toPlanId: String(plan.id), subscriptionId: sub.id });
      }
    }
    await this.repo('customerMemberships').update({ filterByTk: m.id, values });
    return { ...m, ...values };
  }

  async onSubscriptionChanged(subscriptionId: string) {
    const provider = this.svc.provider();
    const sub: ProviderSubscription = await provider.retrieveSubscription(subscriptionId);
    if (sub.livemode !== (this.svc.config.mode === 'live')) return false;
    await this.ensureMembership(sub.id);
    const before = plain(await this.repo('customerMemberships').findOne({ filter: { providerSubscriptionId: sub.id } }));
    const after = await this.applySubscription(sub);
    if (before && after && before.status !== 'cancelled' && after.status === 'cancelled') {
      await this.svc.audit('membership_ended', null, {}, { customerMembershipId: String(before.id), subscriptionId: sub.id, billingStatus: sub.status });
    }
    return !!after;
  }

  /** A paid invoice: one membership payment row (once), and the membership is active again. */
  async onInvoicePaid(invoiceId: string) {
    const provider = this.svc.provider();
    const inv = await provider.retrieveInvoice(invoiceId);
    if (!inv.subscriptionId) return false;
    if (inv.livemode !== (this.svc.config.mode === 'live')) return false;
    const m = await this.ensureMembership(inv.subscriptionId);
    if (!m) return false;
    await this.onSubscriptionChanged(inv.subscriptionId);
    if (inv.status !== 'paid' || inv.amountPaid <= 0) return true; // e.g. the $0 invoice that starts a trial
    return this.serial(`inv:${inv.id}`, () => this.recordInvoicePayment(inv, m));
  }

  private async recordInvoicePayment(inv: any, m: any) {
    const key = `invoice-${inv.id}`;
    const dup = plain(await this.repo('payments').findOne({ filter: { idempotencyKey: key } }));
    if (dup) return true;
    const plan = plain(await this.repo('memberships').findOne({ filterByTk: m.membershipId }));
    const period = inv.periodStart && inv.periodEnd ? ` (${salonDate(inv.periodStart)} – ${salonDate(inv.periodEnd)})` : '';
    let paymentId: any;
    try {
      const row = plain(await this.repo('payments').create({
        values: {
          customerId: m.customerId, customerMembershipId: m.id, appointmentId: null,
          amount: Number(fromCents(inv.amountPaid)), currency: inv.currency || 'usd', status: 'paid', paymentMethod: 'onlineCard', paymentType: 'membership',
          paymentProvider: 'stripe', paymentDate: new Date(), providerPaymentIntentId: inv.paymentIntentId, transactionReference: inv.paymentIntentId || inv.id,
          idempotencyKey: key, notes: `Membership: ${plan?.name || 'plan'}${period}. Charged by Stripe.`,
        },
      }));
      paymentId = row.id;
    } catch (error: any) {
      if (error?.name === 'SequelizeUniqueConstraintError') return true; // recorded by a concurrent event
      throw error;
    }
    await this.svc.audit('membership_payment_recorded', null, { paymentId }, { customerMembershipId: String(m.id), invoiceId: inv.id, amountCents: inv.amountPaid, billingReason: inv.billingReason });
    await this.svc.enrichPayment(paymentId, inv.paymentIntentId).catch(() => undefined);
    return true;
  }

  /** A failed monthly charge: pause the membership while Stripe retries, and tell Admin / Manager. */
  async onInvoiceFailed(invoiceId: string) {
    const provider = this.svc.provider();
    const inv = await provider.retrieveInvoice(invoiceId);
    if (!inv.subscriptionId || inv.livemode !== (this.svc.config.mode === 'live')) return false;
    const m = await this.ensureMembership(inv.subscriptionId);
    if (!m) return false;
    await this.onSubscriptionChanged(inv.subscriptionId);
    await this.repo('customerMemberships').update({ filterByTk: m.id, values: { status: 'paused', lastPaymentFailedAt: new Date() } });
    const plan = plain(await this.repo('memberships').findOne({ filterByTk: m.membershipId }));
    const customer = plain(await this.repo('customers').findOne({ filterByTk: m.customerId, fields: ['firstName', 'lastName'] }));
    const who = [customer?.firstName, customer?.lastName].filter(Boolean).join(' ') || 'A member';
    const next = inv.nextPaymentAttempt ? ` Stripe will try again on ${new Date(inv.nextPaymentAttempt * 1000).toLocaleDateString('en-US', { timeZone: SALON_TZ })}.` : ' No further retry is scheduled; the membership will be cancelled.';
    await this.svc.notifyFinance(`membership-failed:${inv.id}:${inv.attemptCount}`, 'Membership payment failed',
      `${who}'s ${plan?.name || 'membership'} payment of ${formatCents(inv.amountDue || 0)} failed. The membership is paused until a payment succeeds.${next}`);
    await this.svc.audit('membership_payment_failed', null, {}, { customerMembershipId: String(m.id), invoiceId: inv.id, attemptCount: inv.attemptCount });
    return true;
  }
}
