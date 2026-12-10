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
};
export type ProviderPaymentDetails = { chargeId: string | null; receiptUrl: string | null; feeCents: number | null; cardBrand: string | null; cardLast4: string | null };
export type ProviderRefund = { id: string; status: string | null; amount: number; paymentIntentId: string | null; failureReason: string | null };

export interface PaymentProvider {
  readonly name: 'stripe';
  createCheckoutSession(req: CheckoutRequest): Promise<ProviderCheckout>;
  retrieveCheckoutSession(id: string): Promise<ProviderCheckoutState>;
  expireCheckoutSession(id: string): Promise<void>;
  paymentDetails(paymentIntentId: string): Promise<ProviderPaymentDetails>;
  createRefund(input: { paymentIntentId: string; amountCents: number; idempotencyKey: string; metadata: Record<string, string> }): Promise<ProviderRefund>;
  retrieveRefund(id: string): Promise<ProviderRefund>;
  verifyWebhook(rawBody: Buffer, signature: string): any; // throws on a bad signature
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
    };
  }

  async expireCheckoutSession(id: string) {
    await this.client.checkout.sessions.expire(id);
  }

  async paymentDetails(paymentIntentId: string): Promise<ProviderPaymentDetails> {
    const pi = await this.client.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge.balance_transaction'] });
    const charge = pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
    const bt = charge?.balance_transaction && typeof charge.balance_transaction === 'object' ? charge.balance_transaction : null;
    return {
      chargeId: charge?.id ?? null, receiptUrl: charge?.receipt_url ?? null, feeCents: bt ? bt.fee ?? null : null,
      cardBrand: charge?.payment_method_details?.card?.brand ?? null, cardLast4: charge?.payment_method_details?.card?.last4 ?? null,
    };
  }

  async createRefund(input: { paymentIntentId: string; amountCents: number; idempotencyKey: string; metadata: Record<string, string> }): Promise<ProviderRefund> {
    const r = await this.client.refunds.create({ payment_intent: input.paymentIntentId, amount: input.amountCents, metadata: input.metadata }, { idempotencyKey: input.idempotencyKey });
    return mapRefund(r);
  }

  async retrieveRefund(id: string): Promise<ProviderRefund> {
    return mapRefund(await this.client.refunds.retrieve(id));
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
