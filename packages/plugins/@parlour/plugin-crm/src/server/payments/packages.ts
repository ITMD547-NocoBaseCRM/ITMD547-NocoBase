// Package credits: prepaid bundles of visits (services with serviceType 'package', packagePrice, packageSessions).
//
// Decisions (owner, 2026-12-11):
// - Sold at the desk only: cash (explicit confirmation) or a Stripe payment link. Credits exist once paid.
// - Expiry per package: services.packageValidityMonths (blank = never), counted from the purchase.
// - Which services a package's credits cover is set per package (services.packageCreditServiceIds) by Admin /
//   Manager in Payment Settings; a package can't be sold until that is set.
// - Refunds: Admin / Manager refund what they decide (existing refund dialog); the package's unused credits are then
//   removed. No automatic refund amount.
// - No-show: staff choose whether a used credit stays used or is given back. A cancelled appointment gives its
//   credits back automatically (the visit did not happen).
//
// Money: the sale is one `payments` row (paymentType package) – the revenue. Using a credit is not a payment: the
// covered appointment line no longer counts towards what the appointment owes (summary.coveredCents).

import type { Application } from '@nocobase/server';
import { randomUUID } from 'node:crypto';
import { formatCents, fromCents, toCents } from './money';

const plain = (row: any) => (row?.get ? row.get({ plain: true }) : row);
export const PACKAGE_PURPOSE = 'package_purchase';
const KEY_RE = /^[A-Za-z0-9_-]{16,80}$/;
const LINK_HOURS = 24;

const cents = (v: unknown) => {
  if (v === null || v === undefined || v === '') return 0;
  try {
    return toCents(typeof v === 'number' ? v : String(v));
  } catch {
    return 0;
  }
};
const ids = (v: any): string[] => (Array.isArray(v) ? v.map(String).filter(Boolean) : []);

/** Expiry date for a purchase made at `from` with a validity of `months` (null = never). */
export function expiryFor(from: Date, months: number | null | undefined): Date | null {
  if (!months || months <= 0) return null;
  const d = new Date(from.getTime());
  const day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + months);
  if (d.getUTCDate() !== day) d.setUTCDate(0); // e.g. Jan 31 + 1 month = Feb 28/29
  return d;
}

/** Credits left: total minus credits currently used (returned ones come back). */
export function remainingCredits(total: number, uses: Array<{ status: string }>): number {
  return Math.max(0, Number(total || 0) - uses.filter((u) => u.status === 'used').length);
}

export function purchaseState(p: { status: string; expiresAt?: any }, now = new Date()): 'pending' | 'active' | 'expired' | 'refunded' | 'cancelled' {
  if (p.status === 'active' && p.expiresAt && new Date(p.expiresAt).getTime() <= now.getTime()) return 'expired';
  return p.status as any;
}

type Svc = {
  provider(): any;
  config: { mode: string; publicBaseUrl: string };
  actor(ctx: any): { id: number | null; label: string; roles: string[] };
  requireRole(actor: any, allowed: string[], message?: string): void;
  audit(action: string, actor: any, refs: any, details?: any, transaction?: any): Promise<void>;
  enrichPayment(paymentId: any, paymentIntentId: string | null): Promise<void>;
  settings(): Promise<any>;
  refreshAppointmentStatus(appointmentId: any, transaction?: any): Promise<any>;
};

export class PackageCredits {
  private readonly locks = new Map<string, Promise<any>>();

  constructor(
    private readonly app: Application,
    private readonly svc: Svc,
    private readonly roles: { desk: string[]; finance: string[] },
    private readonly fail: (code: string, message: string, status?: number) => Error,
  ) {}

  private get db(): any {
    return this.app.db as any;
  }
  private repo(name: string): any {
    return this.db.getRepository(name);
  }
  private model(name: string): any {
    return this.db.getModel(name);
  }

  /** Runs `run` after any earlier run with the same key (credits of one purchase, one checkout). */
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

  // ---------------------------------------------------------------- packages (catalog and setup)

  private toPackage(s: any, names: Map<string, string>) {
    const creditServiceIds = ids(s.packageCreditServiceIds);
    const priceCents = cents(s.packagePrice);
    const sessions = Number(s.packageSessions || 0);
    const problems: string[] = [];
    if (!creditServiceIds.length) problems.push('Choose the services its credits can be used for (Payment Settings).');
    if (priceCents <= 0) problems.push('The package has no price.');
    if (sessions <= 0) problems.push('The package has no number of sessions.');
    return {
      id: String(s.id), name: s.name, priceCents, sessions, active: !!s.active,
      validityMonths: s.packageValidityMonths ? Number(s.packageValidityMonths) : null,
      creditServiceIds, creditServices: creditServiceIds.map((id) => names.get(id) || `Service #${id}`),
      sellable: !!s.active && !problems.length, problems,
    };
  }

  private async packages() {
    const rows = (await this.repo('services').find({ filter: { serviceType: 'package' }, sort: ['name'] })).map(plain);
    const allIds = Array.from(new Set(rows.flatMap((r: any) => ids(r.packageCreditServiceIds))));
    const named = allIds.length ? (await this.repo('services').find({ filter: { id: { $in: allIds } }, fields: ['id', 'name'] })).map(plain) : [];
    const names = new Map<string, string>(named.map((n: any) => [String(n.id), n.name]));
    return rows.map((r: any) => this.toPackage(r, names));
  }

  /** Payment Settings: every package with its setup, and the services a credit can cover. Admin / Manager. */
  async adminList(ctx: any) {
    this.svc.requireRole(this.svc.actor(ctx), this.roles.finance, 'Only Admin and Manager can set up packages.');
    const services = (await this.repo('services').find({ filter: { serviceType: { $ne: 'package' } }, fields: ['id', 'name', 'price', 'active', 'serviceType'], sort: ['name'] })).map(plain);
    return {
      packages: await this.packages(),
      services: services.filter((s: any) => s.active !== false && (s.serviceType === 'service' || !s.serviceType)).map((s: any) => ({ id: String(s.id), name: s.name, priceCents: s.price === null || s.price === undefined ? null : cents(s.price) })),
    };
  }

  async adminUpdate(ctx: any, input: any) {
    const actor = this.svc.actor(ctx);
    this.svc.requireRole(actor, this.roles.finance, 'Only Admin and Manager can set up packages.');
    const pkg = plain(await this.repo('services').findOne({ filterByTk: input?.packageId }));
    if (!pkg || pkg.serviceType !== 'package') throw this.fail('not_found', 'Package not found.', 404);
    const wanted = ids(input?.creditServiceIds);
    if (!wanted.length) throw this.fail('services', 'Choose at least one service the credits can be used for.', 422);
    const found = (await this.repo('services').find({ filter: { id: { $in: wanted } }, fields: ['id', 'serviceType'] })).map(plain);
    if (found.length !== wanted.length || found.some((s: any) => s.serviceType === 'package')) throw this.fail('services', 'Choose regular services (not packages).', 422);
    let months: number | null = null;
    if (input?.validityMonths !== null && input?.validityMonths !== undefined && input?.validityMonths !== '') {
      months = Number(input.validityMonths);
      if (!Number.isInteger(months) || months < 1 || months > 120) throw this.fail('validity', 'Validity must be a whole number of months between 1 and 120, or empty for no expiry.', 422);
    }
    const before = { creditServiceIds: ids(pkg.packageCreditServiceIds), validityMonths: pkg.packageValidityMonths ?? null };
    await this.repo('services').update({ filterByTk: pkg.id, values: { packageCreditServiceIds: wanted, packageValidityMonths: months } });
    await this.svc.audit('package_setup_changed', actor, {}, { packageId: String(pkg.id), before, after: { creditServiceIds: wanted, validityMonths: months } });
    return this.adminList(ctx);
  }

  // ---------------------------------------------------------------- customer profile

  private async purchasesOf(customerId: any) {
    const purchases = (await this.repo('packagePurchases').find({ filter: { customerId }, sort: ['-createdAt'] })).map(plain);
    const pIds = purchases.map((p: any) => String(p.id));
    const uses = pIds.length ? (await this.repo('packageCreditUses').find({ filter: { purchaseId: { $in: pIds } }, sort: ['-createdAt'] })).map(plain) : [];
    return purchases.map((p: any) => {
      const own = uses.filter((u: any) => String(u.purchaseId) === String(p.id));
      return { ...p, uses: own, remaining: remainingCredits(p.sessionsTotal, own), state: purchaseState(p) };
    });
  }

  async customerSummary(ctx: any, customerId: any) {
    this.svc.requireRole(this.svc.actor(ctx), this.roles.desk);
    const customer = plain(await this.repo('customers').findOne({ filterByTk: customerId, fields: ['id', 'email'] }));
    if (!customer) throw this.fail('not_found', 'Customer not found.', 404);
    const settings = await this.svc.settings();
    const packages = await this.packages();
    const purchases = await this.purchasesOf(customer.id);
    const nameOf = (id: any) => packages.find((p: any) => p.id === String(id))?.name || 'Package';
    return {
      customerId: String(customer.id),
      cashEnabled: !!settings.cashEnabled,
      linksEnabled: !!(settings.paymentLinksEnabled && this.svc.provider()),
      packages: packages.filter((p: any) => p.active).map((p: any) => ({ id: p.id, name: p.name, priceCents: p.priceCents, sessions: p.sessions, validityMonths: p.validityMonths, creditServices: p.creditServices, sellable: p.sellable, problems: p.problems })),
      purchases: purchases.map((p: any) => ({
        id: String(p.id), packageId: String(p.packageServiceId), name: nameOf(p.packageServiceId), state: p.state,
        sessions: Number(p.sessionsTotal), remaining: p.state === 'active' ? p.remaining : 0, used: p.uses.filter((u: any) => u.status === 'used').length,
        priceCents: Number(p.priceCents), purchasedAt: p.purchasedAt || null, expiresAt: p.expiresAt || null, checkoutUrl: p.state === 'pending' ? p.checkoutUrl || null : null,
        uses: p.uses.map((u: any) => ({ id: String(u.id), appointmentId: String(u.appointmentId), status: u.status, at: u.usedAt || u.createdAt, returnedAt: u.returnedAt || null, reason: u.returnReason || null })),
      })),
    };
  }

  /** Sell a package: cash now (credits at once) or a Stripe payment link (credits when paid). Desk roles. */
  async sell(ctx: any, input: any) {
    const actor = this.svc.actor(ctx);
    this.svc.requireRole(actor, this.roles.desk);
    const settings = await this.svc.settings();
    const customer = plain(await this.repo('customers').findOne({ filterByTk: input?.customerId, fields: ['id', 'email'] }));
    if (!customer) throw this.fail('not_found', 'Customer not found.', 404);
    const pkgRow = plain(await this.repo('services').findOne({ filterByTk: input?.packageId }));
    if (!pkgRow || pkgRow.serviceType !== 'package') throw this.fail('not_found', 'Package not found.', 404);
    const pkg = this.toPackage(pkgRow, new Map());
    if (!pkg.sellable) throw this.fail('package', pkg.problems[0] || 'This package cannot be sold.', 422);
    const method = input?.method === 'link' ? 'link' : 'cash';

    if (method === 'cash') {
      if (!settings.cashEnabled) throw this.fail('disabled', 'Cash payments are switched off in Payment Settings.', 409);
      if (input?.confirmed !== true) throw this.fail('confirm', 'Please confirm that the money was received.', 422);
      if (!KEY_RE.test(String(input?.idempotencyKey || ''))) throw this.fail('request', 'Please reload and try again.', 400);
      return this.serial(`sell:${input.idempotencyKey}`, async () => {
        const dup = plain(await this.repo('payments').findOne({ filter: { idempotencyKey: input.idempotencyKey } }));
        if (dup) return { purchaseId: dup.packagePurchaseId ? String(dup.packagePurchaseId) : null, duplicate: true };
        const now = new Date();
        const transaction = await this.db.sequelize.transaction();
        try {
          const purchase = plain(await this.repo('packagePurchases').create({
            values: {
              customerId: customer.id, packageServiceId: pkgRow.id, creditServiceIds: pkg.creditServiceIds, sessionsTotal: pkg.sessions, priceCents: pkg.priceCents,
              status: 'active', purchasedAt: now, expiresAt: expiryFor(now, pkg.validityMonths), createdByUserId: actor.id,
            },
            transaction,
          }));
          const payment = plain(await this.repo('payments').create({
            values: {
              customerId: customer.id, appointmentId: null, amount: Number(fromCents(pkg.priceCents)), currency: settings.currency || 'usd', status: 'paid',
              paymentMethod: 'cash', paymentType: 'package', paymentProvider: 'manual', paymentDate: now, idempotencyKey: input.idempotencyKey,
              packagePurchaseId: purchase.id, notes: `Package: ${pkg.name} (${pkg.sessions} sessions). Recorded by ${actor.label}.`,
            },
            transaction,
          }));
          await this.model('packagePurchases').update({ paymentId: payment.id }, { where: { id: purchase.id }, transaction });
          await this.svc.audit('package_sold', actor, { paymentId: payment.id }, { purchaseId: String(purchase.id), packageId: String(pkgRow.id), method: 'cash', amountCents: pkg.priceCents }, transaction);
          await transaction.commit();
          return { purchaseId: String(purchase.id), duplicate: false };
        } catch (error) {
          await transaction.rollback();
          throw error;
        }
      });
    }

    // Stripe payment link
    const provider = this.svc.provider();
    if (!provider || !settings.paymentLinksEnabled) throw this.fail('disabled', 'Payment links are not available (Stripe or payment links are switched off).', 409);
    const purchase = plain(await this.repo('packagePurchases').create({
      values: { customerId: customer.id, packageServiceId: pkgRow.id, creditServiceIds: pkg.creditServiceIds, sessionsTotal: pkg.sessions, priceCents: pkg.priceCents, status: 'pending', createdByUserId: actor.id },
    }));
    const expiresAt = new Date(Date.now() + LINK_HOURS * 3600 * 1000);
    const attempt = plain(await this.repo('paymentAttempts').create({
      values: {
        purpose: PACKAGE_PURPOSE, source: 'package_link', status: 'created', amountCents: pkg.priceCents, currency: settings.currency || 'usd',
        appointmentId: null, customerId: customer.id, holdsAppointment: false, idempotencyKey: `plink-${randomUUID()}`, expiresAt, createdByUserId: actor.id, packagePurchaseId: purchase.id,
      },
    }));
    try {
      const base = this.svc.config.publicBaseUrl;
      const checkout = await provider.createCheckoutSession({
        amountCents: pkg.priceCents, currency: settings.currency || 'usd', description: `BeautyWithin package: ${pkg.name}`.slice(0, 120), customerEmail: customer.email || null,
        metadata: { attemptId: String(attempt.id), customerId: String(customer.id), purchaseId: String(purchase.id), purpose: PACKAGE_PURPOSE },
        successUrl: `${base}/booking/paid`, cancelUrl: `${base}/booking/paid?cancelled=1`, expiresAt, idempotencyKey: `pcheckout-${attempt.id}`,
      });
      await this.model('paymentAttempts').update({ status: 'open', providerCheckoutId: checkout.id, checkoutUrl: checkout.url }, { where: { id: attempt.id } });
      await this.model('packagePurchases').update({ checkoutUrl: checkout.url }, { where: { id: purchase.id } });
      await this.svc.audit('package_link_created', actor, { attemptId: attempt.id }, { purchaseId: String(purchase.id), packageId: String(pkgRow.id), amountCents: pkg.priceCents });
      return { purchaseId: String(purchase.id), url: checkout.url, expiresAt, name: pkg.name, amountCents: pkg.priceCents };
    } catch (error: any) {
      await this.model('paymentAttempts').update({ status: 'failed', lastError: String(error?.message || 'checkout failed').slice(0, 250), resolvedAt: new Date() }, { where: { id: attempt.id } });
      await this.model('packagePurchases').update({ status: 'cancelled' }, { where: { id: purchase.id } });
      (this.app.logger as any).warn('payments: package checkout creation failed', { attemptId: attempt.id, error: error?.type || 'error', code: error?.code || null, param: error?.param || null });
      throw this.fail('provider', 'The payment link could not be created. Please try again.', 502);
    }
  }

  /** A paid package checkout (verified by the caller against Stripe): record the sale once and add the credits. */
  async onCheckoutPaid(state: { id: string; paymentIntentId: string | null; amountTotal: number | null; currency: string | null }, attempt: any) {
    return this.serial(`checkout:${state.id}`, async () => {
      const purchase = plain(await this.repo('packagePurchases').findOne({ filterByTk: attempt.packagePurchaseId }));
      if (!purchase) return { recorded: false, reason: 'unknown_purchase' };
      if (purchase.paymentId) return { recorded: true, duplicate: true };
      const now = new Date();
      const pkgRow = plain(await this.repo('services').findOne({ filterByTk: purchase.packageServiceId }));
      const transaction = await this.db.sequelize.transaction();
      let paymentId: any;
      try {
        const payment = plain(await this.repo('payments').create({
          values: {
            customerId: purchase.customerId, appointmentId: null, amount: Number(fromCents(Number(state.amountTotal))), currency: state.currency || 'usd', status: 'paid',
            paymentMethod: 'onlineCard', paymentType: 'package', paymentProvider: 'stripe', paymentDate: now, providerCheckoutId: state.id,
            providerPaymentIntentId: state.paymentIntentId, transactionReference: state.paymentIntentId || state.id, paymentAttemptId: attempt.id,
            idempotencyKey: `checkout-${state.id}`, packagePurchaseId: purchase.id, notes: `Package: ${pkgRow?.name || 'package'} (${purchase.sessionsTotal} sessions). Paid online.`,
          },
          transaction,
        }));
        paymentId = payment.id;
        await this.model('packagePurchases').update(
          { status: 'active', purchasedAt: now, expiresAt: expiryFor(now, pkgRow?.packageValidityMonths ? Number(pkgRow.packageValidityMonths) : null), paymentId, checkoutUrl: null },
          { where: { id: purchase.id }, transaction },
        );
        await this.model('paymentAttempts').update({ status: 'succeeded', resolvedAt: now, paymentId }, { where: { id: attempt.id }, transaction });
        await this.svc.audit('package_sold', null, { paymentId, attemptId: attempt.id }, { purchaseId: String(purchase.id), method: 'link', amountCents: state.amountTotal }, transaction);
        await transaction.commit();
      } catch (error: any) {
        await transaction.rollback();
        if (error?.name === 'SequelizeUniqueConstraintError') return { recorded: true, duplicate: true };
        throw error;
      }
      await this.svc.enrichPayment(paymentId, state.paymentIntentId).catch(() => undefined);
      return { recorded: true, paymentId: String(paymentId) };
    });
  }

  /** The link expired or failed: the pending purchase is cancelled (nothing was paid). */
  async onAttemptReleased(attempt: any) {
    if (!attempt?.packagePurchaseId) return;
    await this.model('packagePurchases').update({ status: 'cancelled', checkoutUrl: null }, { where: { id: attempt.packagePurchaseId, status: 'pending' } });
  }

  /** A refund of the package's payment succeeded: unused credits are removed (owner rule). */
  async onPackageRefunded(purchaseId: any) {
    const p = plain(await this.repo('packagePurchases').findOne({ filterByTk: purchaseId }));
    if (!p || p.status === 'refunded') return;
    await this.model('packagePurchases').update({ status: 'refunded', refundedAt: new Date() }, { where: { id: p.id } });
    await this.svc.audit('package_credits_removed', null, {}, { purchaseId: String(p.id), reason: 'payment refunded' });
  }

  /** Marks purchases past their expiry date as expired (the reads already treat them as expired). */
  async expireDue() {
    const due = (await this.repo('packagePurchases').find({ filter: { status: 'active', expiresAt: { $lt: new Date() } }, limit: 50 })).map(plain);
    for (const p of due) await this.model('packagePurchases').update({ status: 'expired' }, { where: { id: p.id, status: 'active' } });
  }

  // ---------------------------------------------------------------- credits at an appointment

  /** Lines covered by a used credit, and the credits available for the other lines (for the desk summary). */
  async appointmentCredits(appointment: any, lines: any[]) {
    const lineIds = lines.map((l) => String(l.id));
    const uses = lineIds.length ? (await this.repo('packageCreditUses').find({ filter: { appointmentId: appointment.id } })).map(plain) : [];
    const active = uses.filter((u: any) => u.status === 'used');
    const purchases = appointment.customerId ? (await this.purchasesOf(appointment.customerId)).filter((p: any) => p.state === 'active' && p.remaining > 0) : [];
    // Names for the panel: the services on the appointment and the packages involved (also those of used credits).
    const usedPurchases = active.length ? (await this.repo('packagePurchases').find({ filter: { id: { $in: active.map((u: any) => String(u.purchaseId)) } }, fields: ['id', 'packageServiceId'] })).map(plain) : [];
    const pkgOfPurchase = new Map<string, string>([...purchases, ...usedPurchases].map((p: any) => [String(p.id), String(p.packageServiceId)]));
    const nameIds = Array.from(new Set([...lines.map((l: any) => String(l.serviceId)), ...pkgOfPurchase.values()]));
    const names = new Map<string, string>();
    if (nameIds.length) for (const s of (await this.repo('services').find({ filter: { id: { $in: nameIds } }, fields: ['id', 'name'] })).map(plain)) names.set(String(s.id), s.name);
    const pkgNames = { get: (packageServiceId: string) => names.get(packageServiceId) };
    return lines.map((l: any) => {
      const used = active.find((u: any) => String(u.appointmentServiceId) === String(l.id));
      const options = used ? [] : purchases.filter((p: any) => ids(p.creditServiceIds).includes(String(l.serviceId))).map((p: any) => ({
        purchaseId: String(p.id), name: pkgNames.get(String(p.packageServiceId)) || 'Package', remaining: p.remaining, expiresAt: p.expiresAt || null,
      }));
      return {
        lineId: String(l.id), serviceId: String(l.serviceId), serviceName: names.get(String(l.serviceId)) || 'Service', priceCents: cents(l.priceAtBooking),
        covered: used ? { useId: String(used.id), purchaseId: String(used.purchaseId), name: names.get(pkgOfPurchase.get(String(used.purchaseId)) || '') || 'Package', usedAt: used.usedAt || used.createdAt } : null,
        options,
      };
    });
  }

  /** Sum of the line prices covered by used credits (they no longer count towards what the appointment owes). */
  async coveredCents(appointmentId: any, transaction?: any) {
    const uses = (await this.repo('packageCreditUses').find({ filter: { appointmentId, status: 'used' }, transaction })).map(plain);
    if (!uses.length) return 0;
    const lines = (await this.repo('appointmentServices').find({ filter: { id: { $in: uses.map((u: any) => String(u.appointmentServiceId)) } }, fields: ['id', 'priceAtBooking'], transaction })).map(plain);
    return lines.reduce((s: number, l: any) => s + cents(l.priceAtBooking), 0);
  }

  async useCredit(ctx: any, input: any) {
    const actor = this.svc.actor(ctx);
    this.svc.requireRole(actor, this.roles.desk);
    return this.serial(`purchase:${input?.purchaseId}`, async () => {
      const appointment = plain(await this.repo('appointments').findOne({ filterByTk: input?.appointmentId, fields: ['id', 'status', 'customerId'] }));
      if (!appointment) throw this.fail('not_found', 'Appointment not found.', 404);
      if (appointment.status === 'cancelled') throw this.fail('cancelled', 'This appointment is cancelled.', 409);
      const line = plain(await this.repo('appointmentServices').findOne({ filterByTk: input?.lineId }));
      if (!line || String(line.appointmentId) !== String(appointment.id)) throw this.fail('not_found', 'That service is not on this appointment.', 404);
      const purchase = (await this.purchasesOf(appointment.customerId)).find((p: any) => String(p.id) === String(input?.purchaseId));
      if (!purchase) throw this.fail('not_found', 'This package does not belong to the appointment’s customer.', 404);
      if (purchase.state !== 'active') throw this.fail('package', `This package is ${purchase.state}.`, 409);
      if (purchase.remaining <= 0) throw this.fail('package', 'This package has no credits left.', 409);
      if (!ids(purchase.creditServiceIds).includes(String(line.serviceId))) throw this.fail('package', 'This package’s credits do not cover that service.', 409);
      const already = plain(await this.repo('packageCreditUses').findOne({ filter: { appointmentServiceId: line.id, status: 'used' } }));
      if (already) return { useId: String(already.id), duplicate: true };
      const use = plain(await this.repo('packageCreditUses').create({
        values: { purchaseId: purchase.id, appointmentId: appointment.id, appointmentServiceId: line.id, status: 'used', usedAt: new Date(), usedByUserId: actor.id, usedByLabel: actor.label },
      }));
      await this.svc.refreshAppointmentStatus(appointment.id);
      await this.svc.audit('package_credit_used', actor, { appointmentId: appointment.id }, { purchaseId: String(purchase.id), useId: String(use.id), lineId: String(line.id), remainingAfter: purchase.remaining - 1 });
      return { useId: String(use.id), remaining: purchase.remaining - 1 };
    });
  }

  /** Give a used credit back (mistake, or a no-show the desk decides not to charge). Desk roles; reason required. */
  async returnCredit(ctx: any, input: any) {
    const actor = this.svc.actor(ctx);
    this.svc.requireRole(actor, this.roles.desk);
    const reason = String(input?.reason || '').trim().slice(0, 300);
    if (!reason) throw this.fail('reason', 'Enter why the credit is given back.', 422);
    const use = plain(await this.repo('packageCreditUses').findOne({ filterByTk: input?.useId }));
    if (!use) throw this.fail('not_found', 'Credit use not found.', 404);
    if (use.status !== 'used') return { useId: String(use.id), duplicate: true };
    const purchase = plain(await this.repo('packagePurchases').findOne({ filterByTk: use.purchaseId }));
    if (purchase && purchaseState(purchase) === 'refunded') throw this.fail('package', 'This package was refunded; its credits cannot be given back.', 409);
    await this.model('packageCreditUses').update({ status: 'returned', returnedAt: new Date(), returnReason: reason, returnedByUserId: actor.id }, { where: { id: use.id, status: 'used' } });
    await this.svc.refreshAppointmentStatus(use.appointmentId);
    await this.svc.audit('package_credit_returned', actor, { appointmentId: use.appointmentId }, { useId: String(use.id), purchaseId: String(use.purchaseId), reason });
    return { useId: String(use.id) };
  }

  /** The appointment was cancelled: its used credits go back (the visit did not happen). */
  async onAppointmentCancelled(appointmentId: any) {
    const uses = (await this.repo('packageCreditUses').find({ filter: { appointmentId, status: 'used' } })).map(plain);
    for (const u of uses) {
      await this.model('packageCreditUses').update({ status: 'returned', returnedAt: new Date(), returnReason: 'Appointment cancelled' }, { where: { id: u.id, status: 'used' } });
      await this.svc.audit('package_credit_returned', null, { appointmentId }, { useId: String(u.id), purchaseId: String(u.purchaseId), reason: 'appointment cancelled' });
    }
  }
}

export const formatPackagePrice = (c: number) => formatCents(c);
