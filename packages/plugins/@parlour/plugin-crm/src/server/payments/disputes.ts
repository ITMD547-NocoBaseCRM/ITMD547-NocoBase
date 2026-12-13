// Card disputes (chargebacks), from Stripe's charge.dispute.* events.
//
// Decisions (owner, 2026-12-12):
// - A lost dispute is money returned: one negative `payments` row (status refunded, paymentType dispute) under the
//   disputed payment, so revenue matches the bank. Stripe's dispute fee is stored on that row (processingFee) and
//   counted with the Stripe fees. Won disputes change nothing.
// - Admin and Manager get an in-app notice for each new dispute and each outcome.
//
// Responding (evidence) happens in the Stripe Dashboard; the CRM shows the deadline and links there. Never send
// customer health information as evidence.

import type { Application } from '@nocobase/server';
import { fromCents } from './money';

const plain = (row: any) => (row?.get ? row.get({ plain: true }) : row);
export const DISPUTE_OPEN = ['warning_needs_response', 'needs_response', 'warning_under_review', 'under_review'];
export const DISPUTE_NEEDS_RESPONSE = ['warning_needs_response', 'needs_response'];
export const REASONS: Record<string, string> = {
  bank_cannot_process: 'Bank cannot process',
  check_returned: 'Check returned',
  credit_not_processed: 'Refund not processed',
  customer_initiated: 'Customer initiated',
  debit_not_authorized: 'Debit not authorized',
  duplicate: 'Duplicate charge',
  fraudulent: 'Fraudulent',
  general: 'General',
  incorrect_account_details: 'Incorrect account details',
  insufficient_funds: 'Insufficient funds',
  noncompliant: 'Noncompliant',
  product_not_received: 'Service not received',
  product_unacceptable: 'Service unacceptable',
  subscription_canceled: 'Subscription cancelled',
  unrecognized: 'Unrecognized',
};
export const STATUS_LABELS: Record<string, string> = {
  warning_needs_response: 'Inquiry: needs response',
  warning_under_review: 'Inquiry: under review',
  warning_closed: 'Inquiry closed',
  needs_response: 'Needs response',
  under_review: 'Under review',
  won: 'Won',
  lost: 'Lost',
  prevented: 'Prevented',
};

const idOf = (v: any): string | null => (typeof v === 'string' ? v : v?.id ?? null);

/** Stripe's fees for the dispute (withdrawal fees minus any fee given back). */
export function disputeFeeCents(obj: any): number | null {
  const txs = Array.isArray(obj?.balance_transactions) ? obj.balance_transactions : null;
  if (!txs) return null;
  return txs.reduce((s: number, t: any) => s + (Number(t?.fee) || 0), 0);
}

/** The stored shape of a Stripe dispute object (no card data). */
export function toDisputeRecord(obj: any) {
  const due = obj?.evidence_details?.due_by;
  return {
    providerDisputeId: String(obj.id),
    providerChargeId: idOf(obj.charge),
    providerPaymentIntentId: idOf(obj.payment_intent),
    amountCents: Number(obj.amount) || 0,
    currency: String(obj.currency || 'usd').toLowerCase(),
    reason: obj.reason ? String(obj.reason) : null,
    status: String(obj.status || ''),
    evidenceDueBy: due ? new Date(Number(due) * 1000) : null,
    hasEvidence: !!obj?.evidence_details?.has_evidence,
    feeCents: disputeFeeCents(obj),
    livemode: !!obj.livemode,
    openedAt: obj.created ? new Date(Number(obj.created) * 1000) : new Date(),
  };
}

type Svc = {
  audit(action: string, actor: any, refs: any, details?: any, transaction?: any): Promise<void>;
  refreshAppointmentStatus(appointmentId: any, transaction?: any): Promise<any>;
  notifyFinance(key: string, title: string, content: string, url?: string): Promise<void>;
};

export class PaymentDisputes {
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

  /** charge.dispute.created / updated / closed / funds_withdrawn / funds_reinstated. */
  async onEvent(type: string, obj: any) {
    if (!obj?.id) return;
    const rec = await this.serial(`dispute:${obj.id}`, () => this.sync(obj));
    const money = `$${fromCents(rec.amountCents)}`;
    const due = rec.evidenceDueBy ? ` by ${new Date(rec.evidenceDueBy).toLocaleDateString('en-US', { timeZone: 'America/Chicago' })}` : '';
    const reason = REASONS[rec.reason || ''] || rec.reason || 'unknown reason';
    if (type === 'charge.dispute.created') {
      await this.svc.notifyFinance(`dispute:${rec.providerDisputeId}:opened`, 'Card payment disputed',
        `A customer disputed a card payment of ${money} (${reason}). Respond in the Stripe Dashboard${due}; see Payments → Disputes. Do not send customer health information as evidence.`);
    } else if (rec.status === 'lost') {
      await this.svc.notifyFinance(`dispute:${rec.providerDisputeId}:lost`, 'Dispute lost',
        `The dispute of ${money} (${reason}) was lost. It is recorded on the Payments page as money returned${rec.feeCents ? `, with a Stripe dispute fee of $${fromCents(rec.feeCents)}` : ''}.`);
    } else if (rec.status === 'won') {
      await this.svc.notifyFinance(`dispute:${rec.providerDisputeId}:won`, 'Dispute won', `The dispute of ${money} (${reason}) was decided in your favour. Nothing changes on the Payments page.`);
    }
  }

  /** Stores the dispute and, once lost, records the money returned (once). Returns the stored row. */
  async sync(obj: any) {
    const values: any = toDisputeRecord(obj);
    const repo = this.repo('paymentDisputes');
    let row = plain(await repo.findOne({ filter: { providerDisputeId: values.providerDisputeId } }));
    let payment: any = null;
    const paymentId = row?.paymentId;
    if (paymentId) payment = plain(await this.repo('payments').findOne({ filterByTk: paymentId }));
    if (!payment && values.providerChargeId) payment = plain(await this.repo('payments').findOne({ filter: { providerChargeId: values.providerChargeId, status: 'paid' } }));
    if (!payment && values.providerPaymentIntentId) payment = plain(await this.repo('payments').findOne({ filter: { providerPaymentIntentId: values.providerPaymentIntentId, status: 'paid' } }));
    if (payment) Object.assign(values, { paymentId: payment.id, appointmentId: payment.appointmentId ?? null, customerId: payment.customerId ?? null });
    if (values.feeCents === null) delete values.feeCents; // keep a known fee when an event has none
    const closing = values.status === 'won' || values.status === 'lost' || values.status === 'warning_closed' || values.status === 'prevented';
    if (closing && !row?.closedAt) values.closedAt = new Date();

    if (!row) {
      row = plain(await repo.create({ values }));
      await this.svc.audit('dispute_opened', null, { paymentId: values.paymentId, appointmentId: values.appointmentId }, { disputeId: values.providerDisputeId, amountCents: values.amountCents, reason: values.reason, status: values.status });
    } else {
      const before = row.status;
      await repo.update({ filterByTk: row.id, values });
      row = { ...row, ...values };
      if (before !== values.status) await this.svc.audit('dispute_status', null, { paymentId: row.paymentId, appointmentId: row.appointmentId }, { disputeId: row.providerDisputeId, from: before, to: values.status });
    }
    if (row.status === 'lost' && !row.disputePaymentId) row.disputePaymentId = await this.recordLoss(row, payment);
    return row;
  }

  /** One negative payments row for a lost dispute, linked to the dispute; safe to call again. */
  private async recordLoss(dispute: any, original: any): Promise<any> {
    const payments = this.repo('payments');
    const existing = plain(await payments.findOne({ filter: { paymentType: 'dispute', transactionReference: dispute.providerDisputeId } }));
    const transaction = await this.db.sequelize.transaction();
    let id: any = existing?.id;
    try {
      if (!id) {
        const created = await payments.create({
          values: {
            customerId: original?.customerId ?? dispute.customerId ?? null,
            appointmentId: original?.appointmentId ?? null,
            customerMembershipId: original?.customerMembershipId ?? null,
            packagePurchaseId: original?.packagePurchaseId ?? null,
            amount: -Number(fromCents(dispute.amountCents)),
            currency: dispute.currency || 'usd',
            status: 'refunded',
            paymentDate: dispute.closedAt || new Date(),
            paymentMethod: original?.paymentMethod || 'onlineCard',
            paymentType: 'dispute',
            paymentProvider: 'stripe',
            transactionReference: dispute.providerDisputeId,
            refundOfPaymentId: original?.id ?? null,
            processingFee: dispute.feeCents ? Number(fromCents(dispute.feeCents)) : null,
            notes: `Card dispute lost (${REASONS[dispute.reason] || dispute.reason || 'no reason given'}).${dispute.feeCents ? ` Stripe dispute fee $${fromCents(dispute.feeCents)}.` : ''}`,
          },
          transaction,
        });
        id = created.get('id');
        if (original?.appointmentId) await this.svc.refreshAppointmentStatus(original.appointmentId, transaction);
        await this.svc.audit('dispute_lost_recorded', null, { paymentId: original?.id, appointmentId: original?.appointmentId }, { disputeId: dispute.providerDisputeId, disputePaymentId: id, amountCents: dispute.amountCents, feeCents: dispute.feeCents ?? null }, transaction);
      }
      await this.repo('paymentDisputes').update({ filterByTk: dispute.id, values: { disputePaymentId: id }, transaction });
      await transaction.commit();
    } catch (error: any) {
      await transaction.rollback();
      if (error?.name === 'SequelizeUniqueConstraintError') {
        const again = plain(await payments.findOne({ filter: { paymentType: 'dispute', transactionReference: dispute.providerDisputeId } }));
        if (again) {
          await this.repo('paymentDisputes').update({ filterByTk: dispute.id, values: { disputePaymentId: again.id } });
          return again.id;
        }
      }
      throw error;
    }
    return id;
  }

  /**
   * Links disputes that arrived before their payment was recorded (Stripe sends the dispute and the payment at the
   * same moment for some cards). Called after a Stripe payment is recorded and before the list is shown.
   */
  async linkPending() {
    const rows = (await this.repo('paymentDisputes').find({ filter: { paymentId: { $eq: null } }, limit: 100 })).map(plain);
    for (const r of rows) {
      await this.serial(`dispute:${r.providerDisputeId}`, async () => {
        const fresh = plain(await this.repo('paymentDisputes').findOne({ filterByTk: r.id }));
        if (!fresh || fresh.paymentId) return;
        let payment: any = null;
        if (fresh.providerChargeId) payment = plain(await this.repo('payments').findOne({ filter: { providerChargeId: fresh.providerChargeId, status: 'paid' } }));
        if (!payment && fresh.providerPaymentIntentId) payment = plain(await this.repo('payments').findOne({ filter: { providerPaymentIntentId: fresh.providerPaymentIntentId, status: 'paid' } }));
        if (!payment) return;
        const link = { paymentId: payment.id, appointmentId: payment.appointmentId ?? null, customerId: payment.customerId ?? null };
        await this.repo('paymentDisputes').update({ filterByTk: fresh.id, values: link });
        await this.svc.audit('dispute_linked', null, { paymentId: payment.id, appointmentId: payment.appointmentId }, { disputeId: fresh.providerDisputeId });
        if (fresh.status === 'lost') {
          if (fresh.disputePaymentId) {
            // The loss was recorded without its payment: attach it now so it counts under the right customer and category.
            await this.repo('payments').update({
              filterByTk: fresh.disputePaymentId,
              values: { refundOfPaymentId: payment.id, customerId: payment.customerId ?? null, appointmentId: payment.appointmentId ?? null, customerMembershipId: payment.customerMembershipId ?? null, packagePurchaseId: payment.packagePurchaseId ?? null },
            });
            if (payment.appointmentId) await this.svc.refreshAppointmentStatus(payment.appointmentId);
          } else {
            await this.recordLoss({ ...fresh, ...link }, payment);
          }
        }
      });
    }
  }

  /** Payments → Disputes (Admin and Manager): open disputes first, then the latest closed ones. */
  async list(ctx: any, actor: { roles: string[] }) {
    if (!actor.roles.some((r) => this.roles.finance.includes(r))) throw this.fail('forbidden', 'Only Admin and Manager can see disputes.', 403);
    await this.linkPending().catch(() => undefined);
    const rows = (await this.repo('paymentDisputes').find({ sort: ['-openedAt', '-id'], limit: 200 })).map(plain);
    const customerIds = Array.from(new Set(rows.map((r: any) => r.customerId).filter((v: any) => v !== null && v !== undefined).map(String)));
    const customers = customerIds.length ? (await this.repo('customers').find({ filter: { id: { $in: customerIds } }, fields: ['id', 'firstName', 'lastName'] })).map(plain) : [];
    const nameOf = (id: any) => {
      const c: any = customers.find((x: any) => String(x.id) === String(id));
      return c ? [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'Customer' : null;
    };
    const now = Date.now();
    const items: any[] = rows.map((r: any) => {
      const open = DISPUTE_OPEN.includes(r.status);
      const due = r.evidenceDueBy ? new Date(r.evidenceDueBy).getTime() : null;
      return {
        id: String(r.id),
        disputeId: r.providerDisputeId,
        paymentId: r.paymentId ? String(r.paymentId) : null,
        appointmentId: r.appointmentId ? String(r.appointmentId) : null,
        customerName: nameOf(r.customerId),
        amountCents: Number(r.amountCents) || 0,
        reason: r.reason,
        reasonLabel: REASONS[r.reason] || r.reason || 'Not given',
        status: r.status,
        statusLabel: STATUS_LABELS[r.status] || r.status,
        open,
        needsResponse: DISPUTE_NEEDS_RESPONSE.includes(r.status),
        evidenceDueBy: r.evidenceDueBy ? new Date(r.evidenceDueBy).toISOString() : null,
        daysLeft: open && due !== null ? Math.ceil((due - now) / 86400000) : null,
        hasEvidence: !!r.hasEvidence,
        feeCents: r.feeCents === null || r.feeCents === undefined ? null : Number(r.feeCents),
        openedAt: r.openedAt ? new Date(r.openedAt).toISOString() : null,
        closedAt: r.closedAt ? new Date(r.closedAt).toISOString() : null,
        disputePaymentId: r.disputePaymentId ? String(r.disputePaymentId) : null,
        stripeUrl: `https://dashboard.stripe.com/${r.livemode ? '' : 'test/'}disputes/${encodeURIComponent(r.providerDisputeId)}`,
      };
    });
    items.sort((a: any, b: any) => Number(b.open) - Number(a.open) || (a.open ? (a.daysLeft ?? 1e9) - (b.daysLeft ?? 1e9) : 0));
    return { items, open: items.filter((i: any) => i.open).length, needsResponse: items.filter((i: any) => i.needsResponse).length };
  }
}
