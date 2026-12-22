import type { Application } from '@nocobase/server';
import { PAYMENT_TABLES } from './schema';
import { PaymentError, PaymentService } from './service';

/**
 * HTTP entry points for payments.
 * - POST <api>/stripe/webhook: Stripe only. Registered before NocoBase's body parser and limited to that one path,
 *   so the exact raw body reaches signature verification; no session, no ACL, no other route affected.
 * - appointmentPayments:* (signed in; Admin / Manager / Receptionist, checked in the service): checkout panel,
 *   cash / other payments, payment links.
 * - paymentAdmin:* (Admin / Manager): settings and refunds.
 * - The payment tables themselves are closed to the generic collection API for every role.
 */

const MAX_WEBHOOK_BYTES = 1024 * 1024;

function readRaw(req: any): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_WEBHOOK_BYTES) {
        reject(Object.assign(new Error('too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function registerPayments(app: Application, service: () => PaymentService) {
  const apiBase = ((process.env.API_BASE_PATH || '/api/').replace(/\/?$/, '/')) as string;
  const webhookPath = `${apiBase}stripe/webhook`;

  app.use(
    async (ctx: any, next: any) => {
      if (ctx.path !== webhookPath) return next();
      ctx.set('Cache-Control', 'no-store');
      if (ctx.method !== 'POST') {
        ctx.status = 405;
        ctx.body = { error: 'method_not_allowed' };
        return;
      }
      if (!String(ctx.get('content-type') || '').startsWith('application/json')) {
        ctx.status = 400;
        ctx.body = { error: 'malformed' };
        return;
      }
      let raw: Buffer;
      try {
        raw = await readRaw(ctx.req);
      } catch (error: any) {
        ctx.status = error?.status || 400;
        ctx.body = { error: 'malformed' };
        return;
      }
      const result = await service().handleWebhook(raw, ctx.get('stripe-signature') || undefined);
      ctx.status = result.status;
      ctx.body = result.body;
    },
    { tag: 'stripeWebhook', after: 'logger', before: 'bodyParser' },
  );

  // GET <api>/membership/portal?token=…: the customer portal link the desk sends (no sign-in; the 7-day token is the
  // key). Redirects to a fresh Stripe portal session, or shows a short message page.
  const portalPath = `${apiBase}membership/portal`;
  app.use(
    async (ctx: any, next: any) => {
      if (ctx.path !== portalPath) return next();
      ctx.set('Cache-Control', 'no-store');
      ctx.set('Referrer-Policy', 'no-referrer');
      if (ctx.method !== 'GET') {
        ctx.status = 405;
        return;
      }
      let result: { url?: string; error?: string };
      try {
        result = await service().memberships.openPortal(String(ctx.query?.token || ''));
      } catch (error: any) {
        app.logger.warn('payments: customer portal failed', { error: error?.message });
        result = { error: 'Online membership management is not available right now. Please try again later or contact the salon.' };
      }
      if (result.url) {
        ctx.redirect(result.url);
        return;
      }
      ctx.status = 200;
      ctx.type = 'html';
      const msg = String(result.error || 'This link is not valid.').replace(/[<>&"]/g, '');
      ctx.body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>BeautyWithin membership</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#3a2a24;line-height:1.5"><h1 style="font-size:1.4rem">Membership</h1><p>${msg}</p></body></html>`;
    },
    { tag: 'membershipPortal', after: 'logger', before: 'bodyParser' },
  );

  const values = (ctx: any) => ({ ...(ctx.action?.params || {}), ...(ctx.action?.params?.values || {}) });
  const run = (handler: (ctx: any) => Promise<any>) => async (ctx: any, next: any) => {
    try {
      ctx.body = await handler(ctx);
    } catch (error: any) {
      const known = error instanceof PaymentError ? error : null;
      if (!known) app.logger.error('payments: request failed', { action: ctx.action?.actionName, error: error instanceof Error ? error.message : 'unknown error' });
      ctx.throw(known ? known.status : 500, known ? known.message : 'The payment service is temporarily unavailable. Please try again.', { code: known ? known.code : 'error' });
    }
    await next();
  };
  const s = service;

  app.resourceManager.define({
    name: 'appointmentPayments',
    actions: {
      summary: run((ctx) => s().deskSummary(ctx, values(ctx).appointmentId)),
      recordManual: run((ctx) => s().recordManualPayment(ctx, values(ctx))),
      createLink: run((ctx) => s().createPaymentLink(ctx, values(ctx))),
    },
  });
  app.acl.allow('appointmentPayments', ['summary', 'recordManual', 'createLink'], 'loggedIn');

  app.resourceManager.define({
    name: 'paymentAdmin',
    actions: {
      getSettings: run((ctx) => s().getSettings(ctx)),
      updateSettings: run((ctx) => s().updateSettings(ctx, values(ctx))),
      refund: run((ctx) => s().refund(ctx, values(ctx))),
      report: run((ctx) => s().report(ctx, values(ctx))),
      revenue: run((ctx) => s().revenue(ctx, values(ctx))),
      recordPayment: run((ctx) => s().recordPayment(ctx, values(ctx))),
      recordPaymentOptions: run((ctx) => s().recordPaymentOptions(ctx, values(ctx))),
      disputes: run((ctx) => s().listDisputes(ctx)),
      payouts: run((ctx) => s().listPayouts(ctx, values(ctx))),
      syncPayouts: run((ctx) => s().syncPayouts(ctx)),
    },
  });
  app.acl.allow('paymentAdmin', ['getSettings', 'updateSettings', 'refund', 'report', 'revenue', 'recordPayment', 'recordPaymentOptions', 'disputes', 'payouts', 'syncPayouts'], 'loggedIn');

  // Memberships on Stripe Billing (customer profile panel). Roles are checked in the service.
  app.resourceManager.define({
    name: 'membershipBilling',
    actions: {
      summary: run((ctx) => s().memberships.summary(ctx, values(ctx).customerId)),
      createLink: run((ctx) => s().memberships.createLink(ctx, values(ctx))),
      cancel: run((ctx) => s().memberships.setCancel(ctx, values(ctx), true)),
      resume: run((ctx) => s().memberships.setCancel(ctx, values(ctx), false)),
      portalLink: run((ctx) => s().memberships.portalLink(ctx, values(ctx))),
    },
  });
  app.acl.allow('membershipBilling', ['summary', 'createLink', 'cancel', 'resume', 'portalLink'], 'loggedIn');

  // Package credits (customer profile, appointment panel, Payment Settings). Roles are checked in the service.
  app.resourceManager.define({
    name: 'packageCredits',
    actions: {
      summary: run((ctx) => s().packages.customerSummary(ctx, values(ctx).customerId)),
      sell: run((ctx) => s().packages.sell(ctx, values(ctx))),
      use: run((ctx) => s().packages.useCredit(ctx, values(ctx))),
      giveBack: run((ctx) => s().packages.returnCredit(ctx, values(ctx))),
      setup: run((ctx) => s().packages.adminList(ctx)),
      updateSetup: run((ctx) => s().packages.adminUpdate(ctx, values(ctx))),
    },
  });
  app.acl.allow('packageCredits', ['summary', 'sell', 'use', 'giveBack', 'setup', 'updateSetup'], 'loggedIn');

  // Stripe Terminal card readers (roles are checked in payments/terminal.ts).
  const READER_ACTIONS = ['setup', 'addReader', 'list', 'charge', 'status', 'cancel', 'simulateTap'];
  app.resourceManager.define({
    name: 'cardReaders',
    actions: Object.fromEntries(READER_ACTIONS.map((a) => [a, run((ctx) => s().cardReader(ctx, a, values(ctx)))])),
  });
  app.acl.allow('cardReaders', READER_ACTIONS, 'loggedIn');

  // Internal payment tables: never through the generic collection API (attempts hold checkout links, events and
  // audit rows are internal). Admin / Manager see their content through the actions above.
  app.acl.use(
    async (ctx: any, next: any) => {
      const resource = ctx.permission?.resourceName;
      if (resource && PAYMENT_TABLES.includes(String(resource).split('.')[0])) ctx.throw(403, 'No permissions');
      await next();
    },
    { tag: 'payment-tables-guard', before: 'allow-manager' },
  );
}
