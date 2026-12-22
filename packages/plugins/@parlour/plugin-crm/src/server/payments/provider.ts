// Payment provider abstraction and the Stripe implementation. Business rules (amounts, balances, authorization)
// live in the payment service; this file only talks to Stripe. One Stripe client per process (lazy).

import type { StripeConfig } from './config';

export type CheckoutRequest = {
  amountCents: number;
  currency: string;
  description: string; // line item name shown on the Stripe page (no personal data)
  customerEmail?: string | null;
  providerCustomerId?: string | null;
  metadata: Record<string, string>; // internal references only
  successUrl: string;
  cancelUrl: string;
  expiresAt: Date;
  idempotencyKey: string;
};

export type ProviderCheckout = { id: string; url: string | null; expiresAt: number | null };
export type ProviderCheckoutState = {
  id: string; status: string | null; paymentStatus: string | null; amountTotal: number | null; currency: string | null;
  paymentIntentId: string | null; customerId: string | null; livemode: boolean; metadata: Record<string, string>;
  mode?: 'payment' | 'subscription' | string | null; subscriptionId?: string | null;
};
export type SubscriptionCheckoutRequest = {
  priceId: string;
  customerEmail?: string | null;
  metadata: Record<string, string>; // internal references only
  trialEnd?: Date | null; // first charge on this date (a manual member's paid-through date)
  successUrl: string;
  cancelUrl: string;
  expiresAt: Date;
  idempotencyKey: string;
};
export type ProviderSubscription = {
  id: string; status: string; cancelAtPeriodEnd: boolean; currentPeriodStart: number | null; currentPeriodEnd: number | null;
  customerId: string | null; endedAt: number | null; priceId: string | null; livemode: boolean; metadata: Record<string, string>;
  latestInvoiceId?: string | null;
};
export type ProviderInvoice = {
  id: string; status: string | null; amountPaid: number; amountDue: number; currency: string | null; subscriptionId: string | null; paymentIntentId: string | null;
  billingReason: string | null; attemptCount: number; nextPaymentAttempt: number | null; periodStart: number | null; periodEnd: number | null; livemode: boolean;
};
export type ProviderPaymentDetails = { chargeId: string | null; receiptUrl: string | null; feeCents: number | null; cardBrand: string | null; cardLast4: string | null };
export type ProviderRefund = { id: string; status: string | null; amount: number; paymentIntentId: string | null; failureReason: string | null };

/** A Stripe payout to the bank (amounts in cents; dates in seconds since 1970). */
export interface ProviderPayout {
  id: string;
  amount: number;
  currency: string;
  status: string; // pending | in_transit | paid | failed | canceled
  arrivalDate: number | null;
  created: number;
  automatic: boolean;
  method: string | null;
  failureMessage: string | null;
  livemode: boolean;
}
/** One line of a payout (a Stripe balance transaction). */
export interface ProviderBalanceLine {
  id: string;
  type: string; // charge | payment | refund | payment_refund | adjustment | stripe_fee | payout | ...
  reportingCategory: string | null;
  amount: number;
  fee: number;
  net: number;
  currency: string;
  sourceId: string | null; // ch_… / py_… / re_… / pyr_… / du_… / dp_…
  chargeId: string | null; // the charge a refund or dispute belongs to, when Stripe gives it
  created: number;
  description: string | null;
}

/** A Stripe Terminal reader (server-driven). */
export interface ProviderReader {
  id: string;
  label: string | null;
  deviceType: string | null;
  status: string | null; // online | offline
  locationId: string | null;
  serialNumber: string | null;
  simulated: boolean;
  action: { type: string | null; status: string | null; failureMessage: string | null; paymentIntentId: string | null } | null;
}
export interface ProviderLocation {
  id: string;
  displayName: string;
  address: { line1: string | null; city: string | null; state: string | null; postalCode: string | null; country: string | null };
}
/** A card-present PaymentIntent, as far as the CRM needs it. */
export interface ProviderIntent {
  id: string;
  status: string; // requires_payment_method | requires_confirmation | requires_capture | processing | succeeded | canceled
  amount: number;
  amountReceived: number;
  currency: string;
  livemode: boolean;
  metadata: Record<string, string>;
  lastError: string | null;
}

export interface PaymentProvider {
  readonly name: 'stripe';
  createCheckoutSession(req: CheckoutRequest): Promise<ProviderCheckout>;
  retrieveCheckoutSession(id: string): Promise<ProviderCheckoutState>;
  expireCheckoutSession(id: string): Promise<void>;
  paymentDetails(paymentIntentId: string): Promise<ProviderPaymentDetails>;
  createRefund(input: { paymentIntentId: string; amountCents: number; idempotencyKey: string; metadata: Record<string, string> }): Promise<ProviderRefund>;
  retrieveRefund(id: string): Promise<ProviderRefund>;
  verifyWebhook(rawBody: Buffer, signature: string): any; // throws on a bad signature
  // Memberships (Stripe Billing)
  ensureMonthlyPrice(input: { planId: string; name: string; amountCents: number; currency: string; productId?: string | null; priceId?: string | null }): Promise<{ productId: string; priceId: string }>;
  createSubscriptionCheckout(req: SubscriptionCheckoutRequest): Promise<ProviderCheckout>;
  retrieveSubscription(id: string): Promise<ProviderSubscription>;
  setCancelAtPeriodEnd(id: string, cancel: boolean): Promise<ProviderSubscription>;
  retrieveInvoice(id: string): Promise<ProviderInvoice>;
  // Payout reconciliation
  listPayouts(input: { createdGte: number; limit: number }): Promise<ProviderPayout[]>;
  retrievePayout(id: string): Promise<ProviderPayout>;
  payoutLines(payoutId: string, max: number): Promise<ProviderBalanceLine[]>;
  // Stripe Terminal (server-driven readers)
  listLocations(): Promise<ProviderLocation[]>;
  createLocation(input: { displayName: string; line1: string; city: string; state: string; postalCode: string; country: string }): Promise<ProviderLocation>;
  listReaders(): Promise<ProviderReader[]>;
  registerReader(input: { registrationCode: string; label: string; locationId: string }): Promise<ProviderReader>;
  retrieveReader(id: string): Promise<ProviderReader>;
  createCardPresentIntent(input: { amountCents: number; currency: string; description: string; metadata: Record<string, string>; idempotencyKey: string }): Promise<ProviderIntent>;
  retrieveIntent(id: string): Promise<ProviderIntent>;
  cancelIntent(id: string): Promise<ProviderIntent>;
  processOnReader(readerId: string, paymentIntentId: string): Promise<ProviderReader>;
  cancelReaderAction(readerId: string): Promise<ProviderReader>;
  /** Test mode only: present a test card on a simulated reader. */
  simulateCardTap(readerId: string, decline: boolean): Promise<ProviderReader>;
  // Customer portal (Stripe Billing portal)
  ensurePortalConfiguration(input: { key: string; headline: string; plans: Array<{ productId: string; priceId: string }> }): Promise<string>;
  createPortalSession(input: { customerId: string; configurationId: string; returnUrl: string }): Promise<string>;
}

let sdk: any | undefined;
/** The Stripe SDK, or null when the package isn't installed (payments then stay disabled). */
export function loadStripeSdk(): any | null {
  if (sdk !== undefined) return sdk;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    sdk = require('stripe');
    sdk = sdk?.default || sdk;
  } catch {
    sdk = null;
  }
  return sdk;
}

export class StripeProvider implements PaymentProvider {
  readonly name = 'stripe' as const;
  private client: any;

  constructor(private readonly config: StripeConfig) {
    const Stripe = loadStripeSdk();
    if (!Stripe || !config.secretKey) throw new Error('Stripe is not configured');
    // The API version pinned by the installed SDK (stripe@23.3.0 → 2026-11-18.endive), passed explicitly. Read from
    // the SDK's public static (its package "exports" do not allow requiring internal files such as cjs/apiVersion.js).
    const apiVersion = typeof Stripe.API_VERSION === 'string' ? Stripe.API_VERSION : undefined;
    this.client = new Stripe(config.secretKey, { ...(apiVersion ? { apiVersion } : {}), maxNetworkRetries: 2, timeout: 20000, appInfo: { name: 'BeautyWithin CRM' } });
  }

  async createCheckoutSession(req: CheckoutRequest): Promise<ProviderCheckout> {
    const s = await this.client.checkout.sessions.create(
      {
        mode: 'payment',
        line_items: [{ quantity: 1, price_data: { currency: req.currency, unit_amount: req.amountCents, product_data: { name: req.description } } }],
        // Cards and card-based wallets only; delayed methods stay off. (API 2026-09-30.endive removed
        // payment_method_types from Checkout Sessions; allowed_payment_method_types replaces it.)
        allowed_payment_method_types: ['card'],
        ...(req.providerCustomerId ? { customer: req.providerCustomerId } : req.customerEmail ? { customer_email: req.customerEmail } : {}),
        client_reference_id: req.metadata.attemptId,
        metadata: req.metadata,
        payment_intent_data: { metadata: req.metadata, description: req.description },
        success_url: req.successUrl,
        cancel_url: req.cancelUrl,
        // Stripe requires expires_at to be at least 30 minutes after it receives the request: never send less than
        // 30 minutes + 2 minutes of margin (network time, clock skew). The CRM's own hold still ends at req.expiresAt.
        expires_at: Math.floor(Math.max(req.expiresAt.getTime(), Date.now() + 32 * 60_000) / 1000),
      },
      { idempotencyKey: req.idempotencyKey },
    );
    return { id: s.id, url: s.url || null, expiresAt: s.expires_at || null };
  }

  async retrieveCheckoutSession(id: string): Promise<ProviderCheckoutState> {
    const s = await this.client.checkout.sessions.retrieve(id);
    return {
      id: s.id, status: s.status ?? null, paymentStatus: s.payment_status ?? null, amountTotal: s.amount_total ?? null, currency: s.currency ?? null,
      paymentIntentId: typeof s.payment_intent === 'string' ? s.payment_intent : s.payment_intent?.id ?? null,
      customerId: typeof s.customer === 'string' ? s.customer : s.customer?.id ?? null, livemode: !!s.livemode, metadata: s.metadata || {},
      mode: s.mode ?? null, subscriptionId: typeof s.subscription === 'string' ? s.subscription : s.subscription?.id ?? null,
    };
  }

  // ---------------------------------------------------------------- memberships (Stripe Billing)

  /** The plan's monthly Price; a new Price is created when the plan's amount changed (existing subscribers keep theirs). */
  async ensureMonthlyPrice(input: { planId: string; name: string; amountCents: number; currency: string; productId?: string | null; priceId?: string | null }) {
    if (input.priceId) {
      const existing = await this.client.prices.retrieve(input.priceId);
      if (existing.active && existing.unit_amount === input.amountCents && existing.currency === input.currency && existing.recurring?.interval === 'month') {
        return { productId: typeof existing.product === 'string' ? existing.product : existing.product.id, priceId: existing.id };
      }
    }
    let productId = input.productId || null;
    if (!productId) {
      const product = await this.client.products.create({ name: input.name, metadata: { planId: input.planId } }, { idempotencyKey: `plan-product-${input.planId}` });
      productId = product.id;
    }
    const price = await this.client.prices.create(
      { product: productId, unit_amount: input.amountCents, currency: input.currency, recurring: { interval: 'month' }, metadata: { planId: input.planId } },
      { idempotencyKey: `plan-price-${input.planId}-${input.amountCents}-${input.currency}` },
    );
    return { productId, priceId: price.id };
  }

  async createSubscriptionCheckout(req: SubscriptionCheckoutRequest): Promise<ProviderCheckout> {
    const trial = req.trialEnd ? Math.floor(req.trialEnd.getTime() / 1000) : null;
    const s = await this.client.checkout.sessions.create(
      {
        mode: 'subscription',
        line_items: [{ price: req.priceId, quantity: 1 }],
        allowed_payment_method_types: ['card'],
        ...(req.customerEmail ? { customer_email: req.customerEmail } : {}),
        client_reference_id: req.metadata.attemptId,
        metadata: req.metadata,
        subscription_data: { metadata: req.metadata, ...(trial ? { trial_end: trial } : {}) },
        success_url: req.successUrl,
        cancel_url: req.cancelUrl,
        // Same margin as one-off checkouts: Stripe needs at least 30 minutes from when it receives the request.
        expires_at: Math.floor(Math.max(req.expiresAt.getTime(), Date.now() + 32 * 60_000) / 1000),
      },
      { idempotencyKey: req.idempotencyKey },
    );
    return { id: s.id, url: s.url || null, expiresAt: s.expires_at || null };
  }

  private toSubscription(s: any): ProviderSubscription {
    // API 2025+ (incl. 2026-11-18.endive): the billing period lives on the subscription item.
    const item = s.items?.data?.[0];
    return {
      id: s.id, status: s.status, cancelAtPeriodEnd: !!s.cancel_at_period_end,
      currentPeriodStart: item?.current_period_start ?? s.current_period_start ?? null,
      currentPeriodEnd: item?.current_period_end ?? s.current_period_end ?? null,
      customerId: typeof s.customer === 'string' ? s.customer : s.customer?.id ?? null, endedAt: s.ended_at ?? null,
      priceId: item?.price?.id ?? null, livemode: !!s.livemode, metadata: s.metadata || {},
      latestInvoiceId: typeof s.latest_invoice === 'string' ? s.latest_invoice : s.latest_invoice?.id ?? null,
    };
  }

  async retrieveSubscription(id: string) {
    return this.toSubscription(await this.client.subscriptions.retrieve(id));
  }

  async setCancelAtPeriodEnd(id: string, cancel: boolean) {
    return this.toSubscription(await this.client.subscriptions.update(id, { cancel_at_period_end: cancel }));
  }

  async retrieveInvoice(id: string): Promise<ProviderInvoice> {
    const inv: any = await this.client.invoices.retrieve(id, { expand: ['payments'] });
    // API 2025+: the subscription is under parent.subscription_details and the PaymentIntent under payments.
    const sub = inv.parent?.subscription_details?.subscription ?? inv.subscription ?? null;
    const payments: any[] = inv.payments?.data || [];
    const pay = payments.find((p) => p.status === 'paid') || payments.find((p) => p.is_default) || payments[0];
    const pi = pay?.payment?.payment_intent ?? inv.payment_intent ?? null;
    const line = inv.lines?.data?.[0];
    return {
      id: inv.id, status: inv.status ?? null, amountPaid: Number(inv.amount_paid || 0), amountDue: Number(inv.amount_due || 0), currency: inv.currency ?? null,
      subscriptionId: typeof sub === 'string' ? sub : sub?.id ?? null, paymentIntentId: typeof pi === 'string' ? pi : pi?.id ?? null,
      billingReason: inv.billing_reason ?? null, attemptCount: Number(inv.attempt_count || 0), nextPaymentAttempt: inv.next_payment_attempt ?? null,
      periodStart: line?.period?.start ?? null, periodEnd: line?.period?.end ?? null, livemode: !!inv.livemode,
    };
  }

  async expireCheckoutSession(id: string) {
    await this.client.checkout.sessions.expire(id);
  }

  async paymentDetails(paymentIntentId: string): Promise<ProviderPaymentDetails> {
    const pi = await this.client.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge.balance_transaction'] });
    const charge = pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
    const bt = charge?.balance_transaction && typeof charge.balance_transaction === 'object' ? charge.balance_transaction : null;
    // Online cards report under `card`, card-reader payments under `card_present`.
    const card = charge?.payment_method_details?.card || charge?.payment_method_details?.card_present || null;
    return {
      chargeId: charge?.id ?? null, receiptUrl: charge?.receipt_url ?? null, feeCents: bt ? bt.fee ?? null : null,
      cardBrand: card?.brand ?? null, cardLast4: card?.last4 ?? null,
    };
  }

  async createRefund(input: { paymentIntentId: string; amountCents: number; idempotencyKey: string; metadata: Record<string, string> }): Promise<ProviderRefund> {
    const r = await this.client.refunds.create({ payment_intent: input.paymentIntentId, amount: input.amountCents, metadata: input.metadata }, { idempotencyKey: input.idempotencyKey });
    return mapRefund(r);
  }

  async retrieveRefund(id: string): Promise<ProviderRefund> {
    return mapRefund(await this.client.refunds.retrieve(id));
  }

  async listPayouts(input: { createdGte: number; limit: number }): Promise<ProviderPayout[]> {
    const out: ProviderPayout[] = [];
    for await (const p of this.client.payouts.list({ created: { gte: input.createdGte }, limit: 100 })) {
      out.push(mapPayout(p));
      if (out.length >= input.limit) break;
    }
    return out;
  }

  async retrievePayout(id: string): Promise<ProviderPayout> {
    return mapPayout(await this.client.payouts.retrieve(id));
  }

  /** What an automatic payout contains (Stripe itemizes automatic payouts only). */
  async payoutLines(payoutId: string, max: number): Promise<ProviderBalanceLine[]> {
    const out: ProviderBalanceLine[] = [];
    for await (const t of this.client.balanceTransactions.list({ payout: payoutId, limit: 100, expand: ['data.source'] })) {
      const src = t.source && typeof t.source === 'object' ? t.source : null;
      const sourceId = typeof t.source === 'string' ? t.source : src?.id ?? null;
      const chargeOf = (v: any) => (typeof v === 'string' ? v : v?.id ?? null);
      out.push({
        id: t.id, type: t.type, reportingCategory: t.reporting_category ?? null, amount: t.amount, fee: t.fee, net: t.net, currency: t.currency,
        sourceId, chargeId: src?.object === 'charge' ? src.id : chargeOf(src?.charge), created: t.created, description: t.description ?? null,
      });
      if (out.length >= max) break;
    }
    return out;
  }

  async listLocations(): Promise<ProviderLocation[]> {
    const out: ProviderLocation[] = [];
    for await (const l of this.client.terminal.locations.list({ limit: 100 })) out.push(mapLocation(l));
    return out;
  }

  async createLocation(input: { displayName: string; line1: string; city: string; state: string; postalCode: string; country: string }) {
    const l = await this.client.terminal.locations.create({
      display_name: input.displayName,
      address: { line1: input.line1, city: input.city, state: input.state, postal_code: input.postalCode, country: input.country },
    });
    return mapLocation(l);
  }

  async listReaders(): Promise<ProviderReader[]> {
    const out: ProviderReader[] = [];
    for await (const r of this.client.terminal.readers.list({ limit: 100 })) out.push(mapReader(r));
    return out;
  }

  async registerReader(input: { registrationCode: string; label: string; locationId: string }) {
    return mapReader(await this.client.terminal.readers.create({ registration_code: input.registrationCode, label: input.label, location: input.locationId }));
  }

  async retrieveReader(id: string) {
    return mapReader(await this.client.terminal.readers.retrieve(id));
  }

  async createCardPresentIntent(input: { amountCents: number; currency: string; description: string; metadata: Record<string, string>; idempotencyKey: string }) {
    const pi = await this.client.paymentIntents.create(
      { amount: input.amountCents, currency: input.currency, allowed_payment_method_types: ['card_present'], capture_method: 'automatic', description: input.description, metadata: input.metadata },
      { idempotencyKey: input.idempotencyKey },
    );
    return mapIntent(pi);
  }

  async retrieveIntent(id: string) {
    return mapIntent(await this.client.paymentIntents.retrieve(id));
  }

  async cancelIntent(id: string) {
    return mapIntent(await this.client.paymentIntents.cancel(id));
  }

  async processOnReader(readerId: string, paymentIntentId: string) {
    return mapReader(await this.client.terminal.readers.processPaymentIntent(readerId, { payment_intent: paymentIntentId }));
  }

  async cancelReaderAction(readerId: string) {
    return mapReader(await this.client.terminal.readers.cancelAction(readerId));
  }

  async simulateCardTap(readerId: string, decline: boolean) {
    if (this.config.mode === 'live') throw new Error('Simulated card taps are only for test mode.');
    const params = decline ? { type: 'card_present', card_present: { number: '4000000000000002' } } : { type: 'card_present' };
    return mapReader(await this.client.testHelpers.terminal.readers.presentPaymentMethod(readerId, params));
  }

  /**
   * The CRM's own portal configuration (found by metadata, updated when the plans change): update card, invoice
   * history, cancel at the end of the period without proration, switch between the membership plans (prorated on the
   * next bill). Customer details are not editable there.
   */
  async ensurePortalConfiguration(input: { key: string; headline: string; plans: Array<{ productId: string; priceId: string }> }) {
    const byProduct = new Map<string, string[]>();
    for (const p of input.plans) byProduct.set(p.productId, [...(byProduct.get(p.productId) || []), p.priceId]);
    const products = Array.from(byProduct, ([product, prices]) => ({ product, prices }));
    const sig = JSON.stringify(products).slice(0, 480);
    const features: any = {
      payment_method_update: { enabled: true },
      invoice_history: { enabled: true },
      customer_update: { enabled: false },
      subscription_cancel: { enabled: true, mode: 'at_period_end', proration_behavior: 'none' },
      subscription_update: products.length > 1
        ? { enabled: true, default_allowed_updates: ['price'], products, proration_behavior: 'create_prorations' }
        : { enabled: false },
    };
    let found: any = null;
    for await (const c of this.client.billingPortal.configurations.list({ active: true, limit: 100 })) {
      if (c.metadata?.bw_key === input.key) {
        found = c;
        break;
      }
    }
    if (found && found.metadata?.bw_sig === sig) return found.id;
    if (found) {
      const updated = await this.client.billingPortal.configurations.update(found.id, { features, metadata: { bw_key: input.key, bw_sig: sig } });
      return updated.id;
    }
    const created = await this.client.billingPortal.configurations.create({ business_profile: { headline: input.headline }, features, metadata: { bw_key: input.key, bw_sig: sig } });
    return created.id;
  }

  async createPortalSession(input: { customerId: string; configurationId: string; returnUrl: string }) {
    const session = await this.client.billingPortal.sessions.create({ customer: input.customerId, configuration: input.configurationId, return_url: input.returnUrl });
    return session.url;
  }

  verifyWebhook(rawBody: Buffer, signature: string) {
    if (!this.config.webhookSecret) throw new Error('Webhook secret not configured');
    return this.client.webhooks.constructEvent(rawBody, signature, this.config.webhookSecret);
  }
}

function mapRefund(r: any): ProviderRefund {
  return {
    id: r.id, status: r.status ?? null, amount: r.amount,
    paymentIntentId: typeof r.payment_intent === 'string' ? r.payment_intent : r.payment_intent?.id ?? null, failureReason: r.failure_reason ?? null,
  };
}

function mapPayout(p: any): ProviderPayout {
  return {
    id: p.id, amount: p.amount, currency: p.currency, status: p.status, arrivalDate: p.arrival_date ?? null, created: p.created,
    automatic: p.automatic !== false, method: p.method ?? null, failureMessage: p.failure_message ?? null, livemode: !!p.livemode,
  };
}

function mapReader(r: any): ProviderReader {
  const a = r.action || null;
  const pi = a?.process_payment_intent?.payment_intent;
  return {
    id: r.id, label: r.label ?? null, deviceType: r.device_type ?? null, status: r.status ?? null,
    locationId: typeof r.location === 'string' ? r.location : r.location?.id ?? null, serialNumber: r.serial_number ?? null,
    simulated: String(r.device_type || '').startsWith('simulated') || /^SIMULATOR/i.test(String(r.serial_number || '')),
    action: a ? { type: a.type ?? null, status: a.status ?? null, failureMessage: a.failure_message ?? null, paymentIntentId: typeof pi === 'string' ? pi : pi?.id ?? null } : null,
  };
}

function mapLocation(l: any): ProviderLocation {
  const a = l.address || {};
  return { id: l.id, displayName: l.display_name, address: { line1: a.line1 ?? null, city: a.city ?? null, state: a.state ?? null, postalCode: a.postal_code ?? null, country: a.country ?? null } };
}

function mapIntent(pi: any): ProviderIntent {
  return {
    id: pi.id, status: pi.status, amount: pi.amount, amountReceived: pi.amount_received ?? 0, currency: pi.currency, livemode: !!pi.livemode,
    metadata: pi.metadata || {}, lastError: pi.last_payment_error?.message ?? null,
  };
}
