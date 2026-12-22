// Payout reconciliation: what each Stripe payout to the bank contains, matched to the CRM.
//
// A payout is read from Stripe (payout.* events, or "Sync with Stripe" on the Payments page for the last 90 days).
// For automatic payouts Stripe lists the balance transactions inside; each line is matched:
//   charge / payment          -> the CRM payment with that charge id
//   refund / payment_refund   -> the CRM refund row with that Stripe refund id
//   dispute adjustment        -> the CRM dispute (paymentDisputes)
//   Stripe fees, other        -> not matched (shown as fees / other)
// A payment, refund or dispute line with no CRM record "needs a look" (money in Stripe the CRM doesn't know about).
// Nothing here changes payments; it only reads and compares.

import type { Application } from '@nocobase/server';
import type { ProviderBalanceLine, ProviderPayout } from './provider';

const plain = (row: any) => (row?.get ? row.get({ plain: true }) : row);
export const LINE_LIMIT = 2000;
export const SYNC_DAYS = 90;

export type LineKind = 'payment' | 'refund' | 'dispute' | 'fee' | 'other' | 'payout';

/** What a balance transaction is, for matching and the summary. */
export function lineKind(l: Pick<ProviderBalanceLine, 'type' | 'reportingCategory' | 'sourceId'>): LineKind {
  const t = l.type;
  if (t === 'payout' || t === 'payout_cancel' || t === 'payout_failure') return 'payout';
  if (t === 'charge' || t === 'payment') return 'payment';
  if (t === 'refund' || t === 'payment_refund' || t === 'payment_failure_refund') return 'refund';
  const src = String(l.sourceId || '');
  if (src.startsWith('du_') || src.startsWith('dp_') || l.reportingCategory === 'dispute' || l.reportingCategory === 'dispute_reversal') return 'dispute';
  if (t === 'stripe_fee' || t === 'tax' || l.reportingCategory === 'fee' || l.reportingCategory === 'other_fees') return 'fee';
  return 'other';
}

/** Totals of a payout's lines (cents). Fees are the fees on every line plus separate fee lines. */
export function summarize(lines: Array<{ kind: string; amountCents: number; feeCents: number; netCents: number; paymentId?: any; disputeId?: any }>) {
  const s = { paymentsCents: 0, refundsCents: 0, disputesCents: 0, feesCents: 0, otherCents: 0, linesNetCents: 0, unmatchedCount: 0, lineCount: 0 };
  for (const l of lines) {
    if (l.kind === 'payout') continue;
    s.lineCount += 1;
    s.linesNetCents += l.netCents;
    s.feesCents += l.feeCents;
    if (l.kind === 'payment') s.paymentsCents += l.amountCents;
    else if (l.kind === 'refund') s.refundsCents += l.amountCents;
    else if (l.kind === 'dispute') s.disputesCents += l.amountCents;
    else if (l.kind === 'fee') s.feesCents += -l.amountCents;
    else s.otherCents += l.amountCents;
    if ((l.kind === 'payment' || l.kind === 'refund') && !l.paymentId) s.unmatchedCount += 1;
    if (l.kind === 'dispute' && !l.disputeId && !l.paymentId) s.unmatchedCount += 1;
  }
  return s;
}

type Svc = {
  provider(): any;
  notifyFinance(key: string, title: string, content: string, url?: string): Promise<void>;
};

export class PaymentPayouts {
  private readonly locks = new Map<string, Promise<any>>();

  constructor(
    private readonly app: Application,
    private readonly svc: Svc,
    private readonly roles: { finance: string[] },
    private readonly fail: (code: string, message: string, status?: number) => Error,
  ) {}

  private get db(): any {
    return this.app.db as any;
  }
  private repo(name: string): any {
    return this.db.getRepository(name);
  }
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
  private requireFinance(actor: { roles: string[] }) {
    if (!actor.roles.some((r) => this.roles.finance.includes(r))) throw this.fail('forbidden', 'Only Admin and Manager can see payouts.', 403);
  }

  /** payout.created / updated / paid / failed / canceled */
  async onEvent(type: string, obj: any) {
    const provider = this.svc.provider();
    if (!provider || !obj?.id) return;
    const payout = await provider.retrievePayout(obj.id);
    const row = await this.sync(payout);
    if (payout.status === 'failed') {
      await this.svc.notifyFinance(`payout:${payout.id}:failed`, 'Stripe payout failed',
        `A payout of $${(payout.amount / 100).toFixed(2)} to the bank failed${payout.failureMessage ? ` (${payout.failureMessage})` : ''}. Check the bank details in the Stripe Dashboard; Stripe returns the money to the balance.`);
    }
    return row;
  }

  /** Stores a payout; reads and matches its lines when they are new or the payout changed. */
  async sync(p: ProviderPayout, opts: { refetch?: boolean } = {}) {
    return this.serial(`payout:${p.id}`, async () => {
      const repo = this.repo('paymentPayouts');
      let row = plain(await repo.findOne({ filter: { providerPayoutId: p.id } }));
      const values: any = {
        providerPayoutId: p.id, amountCents: p.amount, currency: String(p.currency || 'usd').toLowerCase(), status: p.status,
        arrivalDate: p.arrivalDate ? new Date(p.arrivalDate * 1000) : null, initiatedAt: new Date(p.created * 1000), automatic: !!p.automatic,
        failureMessage: p.failureMessage, livemode: !!p.livemode,
      };
      const changed = !row || row.status !== p.status || Number(row.amountCents) !== p.amount;
      if (!row) row = plain(await repo.create({ values }));
      else if (changed) {
        await repo.update({ filterByTk: row.id, values });
        row = { ...row, ...values };
      }
      const provider = this.svc.provider();
      const haveLines = (await this.repo('paymentPayoutLines').count({ filter: { payoutId: row.id } })) > 0;
      if (p.automatic && provider && (!haveLines || changed || opts.refetch)) {
        const lines = await provider.payoutLines(p.id, LINE_LIMIT);
        for (const l of lines) {
          const kind = lineKind(l);
          const v = {
            payoutId: row.id, balanceTransactionId: l.id, type: l.type, kind, amountCents: l.amount, feeCents: l.fee, netCents: l.net,
            sourceId: l.sourceId, chargeId: l.chargeId, description: l.description ? String(l.description).slice(0, 250) : null, occurredAt: new Date(l.created * 1000),
          };
          const existing = plain(await this.repo('paymentPayoutLines').findOne({ filter: { balanceTransactionId: l.id } }));
          if (existing) await this.repo('paymentPayoutLines').update({ filterByTk: existing.id, values: v });
          else await this.repo('paymentPayoutLines').create({ values: v });
        }
      }
      return this.reconcile(row, !!p.automatic);
    });
  }

  /** Matches stored lines to CRM payments, refunds and disputes and stores the totals. */
  async reconcile(row: any, itemized: boolean) {
    const lines = (await this.repo('paymentPayoutLines').find({ filter: { payoutId: row.id }, limit: LINE_LIMIT + 10 })).map(plain);
    for (const l of lines) {
      if (l.paymentId || l.disputeId) continue;
      let paymentId: any = null;
      let disputeId: any = null;
      if (l.kind === 'payment' && l.sourceId) {
        const p = plain(await this.repo('payments').findOne({ filter: { providerChargeId: l.sourceId } }));
        paymentId = p?.id ?? null;
      } else if (l.kind === 'refund' && l.sourceId) {
        const p = plain(await this.repo('payments').findOne({ filter: { providerRefundId: l.sourceId } }));
        paymentId = p?.id ?? null;
      } else if (l.kind === 'dispute' && l.sourceId) {
        const d = plain(await this.repo('paymentDisputes').findOne({ filter: { providerDisputeId: l.sourceId } }));
        disputeId = d?.id ?? null;
        paymentId = d?.disputePaymentId ?? null;
      }
      if (paymentId || disputeId) {
        await this.repo('paymentPayoutLines').update({ filterByTk: l.id, values: { paymentId, disputeId } });
        Object.assign(l, { paymentId, disputeId });
      }
    }
    const totals = summarize(lines.map((l: any) => ({ ...l, amountCents: Number(l.amountCents) || 0, feeCents: Number(l.feeCents) || 0, netCents: Number(l.netCents) || 0 })));
    const values = { ...totals, itemized: itemized && lines.length > 0, reconciledAt: new Date() };
    await this.repo('paymentPayouts').update({ filterByTk: row.id, values });
    return { ...row, ...values };
  }

  /** "Sync with Stripe": payouts created in the last 90 days, read again from Stripe and reconciled. */
  async syncRecent(actor: { roles: string[] }) {
    this.requireFinance(actor);
    const provider = this.svc.provider();
    if (!provider) throw this.fail('not_configured', 'Stripe is not set up.', 409);
    const since = Math.floor(Date.now() / 1000) - SYNC_DAYS * 86400;
    const payouts: ProviderPayout[] = await provider.listPayouts({ createdGte: since, limit: 100 });
    for (const p of payouts) await this.sync(p);
    return { synced: payouts.length };
  }

  /** Payouts arriving in [from, to), newest first, with their lines. */
  async list(actor: { roles: string[] }, range: { from: Date; to: Date }) {
    this.requireFinance(actor);
    const rows = (await this.repo('paymentPayouts').find({ filter: { arrivalDate: { $gte: range.from.toISOString(), $lt: range.to.toISOString() } }, sort: ['-arrivalDate', '-id'], limit: 200 })).map(plain);
    const ids = rows.map((r: any) => r.id);
    const lines = ids.length ? (await this.repo('paymentPayoutLines').find({ filter: { payoutId: { $in: ids } }, sort: ['occurredAt', 'id'], limit: 5000 })).map(plain) : [];
    const payIds = Array.from(new Set(lines.map((l: any) => l.paymentId).filter((v: any) => v !== null && v !== undefined).map(String)));
    const pays = payIds.length ? (await this.repo('payments').find({ filter: { id: { $in: payIds } }, fields: ['id', 'customerId', 'paymentType', 'paymentDate'] })).map(plain) : [];
    const custIds = Array.from(new Set(pays.map((p: any) => p.customerId).filter((v: any) => v !== null && v !== undefined).map(String)));
    const custs = custIds.length ? (await this.repo('customers').find({ filter: { id: { $in: custIds } }, fields: ['id', 'firstName', 'lastName'] })).map(plain) : [];
    const nameOf = (pid: any) => {
      const p: any = pays.find((x: any) => String(x.id) === String(pid));
      const c: any = p && custs.find((x: any) => String(x.id) === String(p.customerId));
      return c ? [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'Customer' : null;
    };
    const items = rows.map((r: any) => {
      const own = lines.filter((l: any) => String(l.payoutId) === String(r.id) && l.kind !== 'payout');
      const n = (v: any) => (v === null || v === undefined ? null : Number(v));
      return {
        id: String(r.id),
        payoutId: r.providerPayoutId,
        amountCents: Number(r.amountCents) || 0,
        status: r.status,
        arrivalDate: r.arrivalDate ? new Date(r.arrivalDate).toISOString() : null,
        initiatedAt: r.initiatedAt ? new Date(r.initiatedAt).toISOString() : null,
        automatic: !!r.automatic,
        itemized: !!r.itemized,
        failureMessage: r.failureMessage || null,
        paymentsCents: n(r.paymentsCents), refundsCents: n(r.refundsCents), disputesCents: n(r.disputesCents), feesCents: n(r.feesCents), otherCents: n(r.otherCents),
        linesNetCents: n(r.linesNetCents),
        balanced: r.itemized ? Number(r.linesNetCents) === Number(r.amountCents) : null,
        unmatchedCount: Number(r.unmatchedCount) || 0,
        lineCount: Number(r.lineCount) || 0,
        stripeUrl: `https://dashboard.stripe.com/${r.livemode ? '' : 'test/'}payouts/${encodeURIComponent(r.providerPayoutId)}`,
        lines: own.map((l: any) => ({
          id: String(l.id), kind: l.kind, type: l.type, amountCents: Number(l.amountCents) || 0, feeCents: Number(l.feeCents) || 0, netCents: Number(l.netCents) || 0,
          occurredAt: l.occurredAt ? new Date(l.occurredAt).toISOString() : null, sourceId: l.sourceId, description: l.description,
          paymentId: l.paymentId ? String(l.paymentId) : null, customerName: l.paymentId ? nameOf(l.paymentId) : null,
          matched: l.kind === 'fee' || l.kind === 'other' ? null : !!(l.paymentId || l.disputeId),
        })),
      };
    });
    return { items, lastSyncedAt: rows.reduce((m: any, r: any) => (r.reconciledAt && (!m || r.reconciledAt > m) ? r.reconciledAt : m), null) };
  }
}
