import { describe, expect, it } from 'vitest';
import { publicConfig, readStripeConfig } from '../config';

describe('Stripe configuration', () => {
  it('is off without keys and never exposes secrets', () => {
    const c = readStripeConfig({});
    expect(c.configured).toBe(false);
    expect(c.problems[0]).toMatch(/STRIPE_SECRET_KEY/);
    expect(JSON.stringify(publicConfig(c, true))).not.toMatch(/sk_|whsec_[A-Za-z0-9]/);
  });
  it('accepts test keys with a webhook secret', () => {
    const c = readStripeConfig({ STRIPE_SECRET_KEY: 'sk_test_abc', STRIPE_WEBHOOK_SECRET: 'whsec_abc' });
    expect(c).toMatchObject({ configured: true, mode: 'test' });
    expect(JSON.stringify(publicConfig(c, true))).not.toContain('sk_test_abc');
  });
  it('refuses live keys unless approved, and requires https for live', () => {
    expect(readStripeConfig({ STRIPE_SECRET_KEY: 'sk_live_x', STRIPE_WEBHOOK_SECRET: 'whsec_x' }).configured).toBe(false);
    expect(readStripeConfig({ STRIPE_SECRET_KEY: 'sk_live_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', PAYMENTS_LIVE_MODE_APPROVED: 'true' }).configured).toBe(false);
    expect(readStripeConfig({ STRIPE_SECRET_KEY: 'sk_live_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', PAYMENTS_LIVE_MODE_APPROVED: 'true', APP_PUBLIC_URL: 'https://crm.example.com' }).configured).toBe(true);
  });
  it('needs the webhook secret to confirm payments', () => {
    expect(readStripeConfig({ STRIPE_SECRET_KEY: 'sk_test_abc' }).configured).toBe(false);
  });
  it('reports a missing SDK', () => {
    expect(publicConfig(readStripeConfig({ STRIPE_SECRET_KEY: 'sk_test_a', STRIPE_WEBHOOK_SECRET: 'whsec_a' }), false)).toMatchObject({ configured: false, sdkInstalled: false });
  });
});
