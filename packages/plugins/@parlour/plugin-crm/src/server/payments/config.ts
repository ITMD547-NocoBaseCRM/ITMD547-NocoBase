// Payment provider configuration, read once from the environment. Secrets never leave the server and are never
// logged; only non-secret facts (configured, test/live, missing variables) are exposed to the Payment Settings page.

export type StripeConfig = {
  configured: boolean;
  mode: 'test' | 'live' | null;
  secretKey: string | null; // server only
  webhookSecret: string | null; // server only
  publicBaseUrl: string;
  terminalLocationId: string | null;
  problems: string[];
};

/**
 * - STRIPE_SECRET_KEY: sk_test_… / rk_test_… during development. A live key is refused unless
 *   PAYMENTS_LIVE_MODE_APPROVED=true is also set (live payments need explicit approval).
 * - STRIPE_WEBHOOK_SECRET: whsec_… (Dashboard endpoint secret, or the value printed by `stripe listen`).
 * - APP_PUBLIC_URL: the public https origin used for Checkout success / cancel URLs (same variable the booking
 *   pages use). Defaults to http://localhost:<APP_PORT> for development.
 * - STRIPE_TERMINAL_LOCATION_ID: optional, only for Stripe Terminal.
 */
export function readStripeConfig(env: Record<string, string | undefined> = process.env): StripeConfig {
  const problems: string[] = [];
  const key = (env.STRIPE_SECRET_KEY || '').trim();
  const webhook = (env.STRIPE_WEBHOOK_SECRET || '').trim();
  let mode: StripeConfig['mode'] = null;
  if (!key) problems.push('STRIPE_SECRET_KEY is not set.');
  else if (/^(sk|rk)_test_/.test(key)) mode = 'test';
  else if (/^(sk|rk)_live_/.test(key)) {
    if (env.PAYMENTS_LIVE_MODE_APPROVED === 'true') mode = 'live';
    else problems.push('A live Stripe key is set but live payments are not approved (PAYMENTS_LIVE_MODE_APPROVED). Use a test key.');
  } else problems.push('STRIPE_SECRET_KEY does not look like a Stripe secret key.');
  if (key && !webhook) problems.push('STRIPE_WEBHOOK_SECRET is not set: payments could not be confirmed.');
  else if (webhook && !webhook.startsWith('whsec_')) problems.push('STRIPE_WEBHOOK_SECRET does not look like a webhook signing secret.');
  const port = env.APP_PORT || '13000';
  const publicBaseUrl = (env.APP_PUBLIC_URL || env.BOOKING_PUBLIC_BASE_URL || `http://localhost:${port}`).trim().replace(/\/+$/, '');
  if (mode === 'live' && !publicBaseUrl.startsWith('https://')) problems.push('APP_PUBLIC_URL must be an https:// address for live payments.');
  const configured = !!mode && !!webhook && webhook.startsWith('whsec_') && !(mode === 'live' && !publicBaseUrl.startsWith('https://'));
  return {
    configured,
    mode,
    secretKey: mode ? key : null,
    webhookSecret: webhook.startsWith('whsec_') ? webhook : null,
    publicBaseUrl,
    terminalLocationId: (env.STRIPE_TERMINAL_LOCATION_ID || '').trim() || null,
    problems,
  };
}

/** What the UI may know. */
export function publicConfig(c: StripeConfig, sdkAvailable: boolean) {
  return { configured: c.configured && sdkAvailable, mode: c.mode, sdkInstalled: sdkAvailable, terminal: !!c.terminalLocationId, problems: sdkAvailable ? c.problems : ['The Stripe SDK is not installed (yarn workspace @parlour/plugin-crm add stripe@23.3.0).', ...c.problems] };
}
