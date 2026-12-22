// Tests for the Payments overview block (scripts/ui/payments-management.js); no running NocoBase needed.
// Run: yarn test:payments-management

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { installDom } = require('./test-support/jsdom-env');

installDom();

const React = require('react');
const antd = require('antd');
const { act, cleanup, fireEvent, render, screen, waitFor, within } = require('@testing-library/react');
const { layoutWithBlockFirst } = require('./apply-payments-management');

const CODE = fs.readFileSync(path.join(__dirname, 'ui', 'payments-management.js'), 'utf8');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const settle = async (ms = 40) => act(async () => new Promise((r) => setTimeout(r, ms)));
test.afterEach(() => cleanup());

const ROWS = [
  { id: '61', paidAt: '2026-12-10T22:50:00Z', amountCents: -1000, status: 'refunded', method: 'onlineCard', type: 'refund', provider: 'stripe', customerName: 'Pay Test', appointmentId: '1', reference: null, card: null, receiptUrl: null, feeCents: null, refundOfPaymentId: '60', notes: null, refundableCents: 0, refunds: [] },
  { id: '60', paidAt: '2026-12-10T21:22:00Z', amountCents: 13900, status: 'paid', method: 'onlineCard', type: 'service', provider: 'stripe', customerName: 'Pay Test', appointmentId: '1', reference: null, card: 'visa •••• 4242', receiptUrl: 'https://pay.stripe.com/receipts/x', feeCents: 433, refundOfPaymentId: null, notes: null, refundableCents: 12900, refunds: [{ id: '70', amountCents: 1000, status: 'succeeded', reason: 'test', stillOwed: true, at: '2026-12-10T22:50:00Z' }] },
  { id: '62', paidAt: '2026-12-09T15:00:00Z', amountCents: 6500, status: 'paid', method: 'cash', type: 'service', provider: 'manual', customerName: '=HYPERLINK("x")', appointmentId: '2', reference: '+SAMPLE', card: null, receiptUrl: null, feeCents: null, refundOfPaymentId: null, notes: 'Line one, "quoted"', refundableCents: 6500, refunds: [] },
];
const REPORT = { totals: { receivedCents: 20400, refundedCents: 1000, netCents: 19400, feesCents: 433, payments: 2, refunds: 1, rows: 3 }, items: ROWS, page: 1, pages: 1, total: 3, pageSize: 25, attention: [{ kind: 'refund_failed', id: '71', paymentId: '62', appointmentId: '2', amountCents: 500, at: '2026-12-10T10:00:00Z', text: 'Refund failed: card_declined' }], currency: 'usd', canRefund: true };

async function mount({ report = REPORT, status, onAction, disputes, payouts } = {}) {
  const requests = [];
  let element;
  const ctx = {
    libs: { React, antd },
    api: {
      request: async (config) => {
        requests.push(config);
        if (status) throw Object.assign(new Error('denied'), { response: { status } });
        if (config.url === 'paymentAdmin:report') return { data: { data: report } };
        if (config.url === 'paymentAdmin:disputes' && disputes) return { data: { data: disputes } };
        if (config.url === 'paymentAdmin:payouts' && payouts) return { data: { data: payouts } };
        const out = onAction ? onAction(config) : {};
        return { data: { data: out } };
      },
    },
    render: (node) => {
      element = node;
    },
  };
  await new AsyncFunction('ctx', CODE)(ctx);
  const view = render(element);
  await settle();
  return { view, requests };
}

test('loads this month from the report and shows the server totals and attention items', async () => {
  const { requests } = await mount();
  const q = requests.find((r) => r.url === 'paymentAdmin:report');
  assert.equal(q.url, 'paymentAdmin:report');
  const from = new Date(q.data.from);
  const to = new Date(q.data.to);
  assert.equal(from.getDate(), 1, 'starts on the 1st (local time)');
  assert.equal(from.getHours(), 0);
  assert.equal(to.getDate(), 1, 'ends at the start of next month (exclusive)');
  assert.equal(q.data.page, 1);
  const totals = screen.getByLabelText('Totals for the selected range');
  assert.ok(within(totals).getByText('$204.00'));
  assert.ok(within(totals).getByText('−$10.00'));
  assert.ok(within(totals).getByText('$194.00'));
  assert.ok(within(totals).getByText('$4.33'));
  assert.ok(screen.getByText('1 item needs attention'));
  assert.ok(screen.getByText(/Refund failed: card_declined/));
  assert.ok(screen.getByText('visa •••• 4242'));
  assert.equal(screen.getAllByRole('button', { name: 'Refund' }).length, 2, 'only payments with something left to refund');
});

test('changing a filter asks the server again from page 1', async () => {
  const { requests } = await mount();
  fireEvent.click(screen.getByText('Refunds'));
  await settle(60);
  const last = requests.filter((r) => r.url === 'paymentAdmin:report').pop();
  assert.equal(last.data.kind, 'refunds');
  assert.equal(last.data.page, 1);
});

test('search is sent to the server after typing stops', async () => {
  const { requests } = await mount();
  fireEvent.change(screen.getByLabelText('Search payments'), { target: { value: 'pay test' } });
  await settle(500);
  const last = requests.filter((r) => r.url === 'paymentAdmin:report').pop();
  assert.equal(last.data.search, 'pay test');
});

test('CSV export asks for all rows and neutralises formula-like text', async () => {
  let csv = null;
  let downloadName = null;
  global.Blob = class {
    constructor(parts) {
      csv = parts.join('');
    }
  };
  global.URL.createObjectURL = () => 'blob:test';
  global.URL.revokeObjectURL = () => {};
  const click = window.HTMLAnchorElement.prototype.click;
  window.HTMLAnchorElement.prototype.click = function () {
    downloadName = this.download;
  };
  try {
    const { requests } = await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    await settle(80);
    const call = requests.filter((r) => r.url === 'paymentAdmin:report').pop();
    assert.equal(call.data.exportAll, true);
    assert.equal(call.data.pageSize, 5000);
    assert.match(downloadName, /^payments-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.csv$/);
    const lines = csv.replace(/^﻿/, '').split('\r\n');
    assert.match(lines[0], /^Date,Customer,Amount,Status/);
    assert.ok(lines[1].includes(',-10.00,refunded,'), 'amounts are plain numbers');
    assert.ok(lines[3].includes(`"'=HYPERLINK(""x"")"`), 'formula-like customer name is prefixed and quoted');
    assert.ok(lines[3].includes(",'+SAMPLE,"), 'formula-like reference is prefixed');
    assert.ok(lines[3].includes('"Line one, ""quoted"""'));
  } finally {
    window.HTMLAnchorElement.prototype.click = click;
  }
});

test('a refund from the overview needs a reason and the still-owed answer', async () => {
  const { requests } = await mount({ onAction: () => ({ refundId: '9', status: 'pending' }) });
  fireEvent.click(screen.getAllByRole('button', { name: 'Refund' })[0]);
  await settle();
  const dialog = screen.getByRole('dialog');
  assert.equal(within(dialog).getByLabelText('Refund amount').value, '129.00');
  const ok = within(dialog).getByRole('button', { name: 'Refund through Stripe' });
  fireEvent.change(within(dialog).getByLabelText('Refund reason'), { target: { value: 'Unhappy with service' } });
  assert.equal(ok.disabled, true);
  fireEvent.click(within(dialog).getByLabelText(/^No – lower what this appointment costs/));
  fireEvent.click(ok);
  await settle(60);
  const call = requests.find((r) => r.url === 'paymentAdmin:refund');
  assert.deepEqual({ ...call.data, idempotencyKey: undefined }, { paymentId: '60', amount: '129.00', reason: 'Unhappy with service', stillOwed: false, idempotencyKey: undefined });
});

test('no page heading; the Columns menu hides columns, keeps Customer and Amount, and is remembered', async () => {
  window.localStorage.clear();
  const first = await mount();
  assert.equal(screen.queryByText('Payments overview'), null, 'no heading inside the block');
  assert.ok(screen.getByRole('columnheader', { name: 'Reference' }));
  fireEvent.click(screen.getByRole('button', { name: 'Columns' }));
  await settle();
  const group = await screen.findByRole('group', { name: 'Visible columns' });
  const box = (label) => within(group).getByLabelText(label);
  assert.equal(box('Customer (always)').disabled, true);
  assert.equal(box('Amount (always)').disabled, true);
  fireEvent.click(box('Reference'));
  await settle();
  assert.equal(screen.queryByRole('columnheader', { name: 'Reference' }), null);
  assert.ok(screen.getByRole('columnheader', { name: 'Customer' }));
  assert.ok(screen.getByRole('button', { name: 'Columns (7/8)' }));
  assert.deepEqual(JSON.parse(window.localStorage.getItem('bw.payments.overview.columns.v1')), ['reference']);
  first.view.unmount();
  cleanup();
  await mount();
  assert.equal(screen.queryByRole('columnheader', { name: 'Reference' }), null, 'remembered after reload');
  window.localStorage.clear();
});

test('Clear filters appears once a filter is set and resets them', async () => {
  const { requests } = await mount();
  assert.equal(screen.queryByRole('button', { name: 'Clear filters' }), null);
  fireEvent.change(screen.getByLabelText('Search payments'), { target: { value: 'rachel' } });
  await settle(500);
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  await settle(500);
  const last = requests.filter((r) => r.url === 'paymentAdmin:report').pop();
  assert.equal(last.data.search, '');
  assert.equal(screen.getByLabelText('Search payments').value, '');
});

test('roles the server refuses get a short notice instead of data', async () => {
  await mount({ status: 403 });
  assert.ok(screen.getByText('Only Admin and Manager can see the payments overview.'));
});

test('an older sample refund (paid, type refund, positive) shows as a refund with a negative amount and no Refund button', async () => {
  const old = { ...ROWS[2], id: '90', amountCents: 2000, status: 'paid', type: 'refund', customerName: 'Old Sample', refundableCents: 0, notes: null, reference: null };
  await mount({ report: { ...REPORT, items: [old], total: 1 } });
  const row = screen.getByText('Old Sample').closest('tr');
  assert.ok(within(row).getByText('−$20.00'));
  assert.ok(within(row).getByText('Refund'));
  assert.equal(within(row).queryByText('Paid'), null);
  assert.equal(within(row).queryByRole('button', { name: 'Refund' }), null);
});

test('date filter offers longer ranges so older records can be found', async () => {
  await mount();
  const select = screen.getAllByLabelText('Date range').find((el) => el.getAttribute('role') === 'combobox');
  fireEvent.mouseDown(select.closest('.ant-select-selector'));
  await settle();
  assert.ok(await screen.findByText('Last 3 months'));
  assert.ok(await screen.findByText('This year'));
});

test('Add payment: search a customer, pick an appointment (amount prefilled), confirm, sent once with a key', async () => {
  const options = (c) => {
    if (c.data.search) return { customers: [{ id: '7', name: 'Pay Test', contact: 'pay@example.com' }], cashEnabled: false };
    return { appointments: [{ id: '42', startTime: '2026-12-21T16:00:00Z', status: 'scheduled', totalCents: 11500, outstandingCents: 11500 }, { id: '43', startTime: '2026-12-01T16:00:00Z', status: 'cancelled', totalCents: 5000, outstandingCents: 0 }] };
  };
  const { requests } = await mount({ onAction: (c) => (c.url === 'paymentAdmin:recordPaymentOptions' ? options(c) : { paymentId: '900', duplicate: false }) });
  fireEvent.click(screen.getByRole('button', { name: 'Add payment' }));
  await settle();
  const dialog = screen.getByRole('dialog');
  const ok = within(dialog).getByRole('button', { name: 'Add payment' });
  assert.equal(ok.disabled, true);
  const cust = within(dialog).getAllByLabelText('Customer').find((el) => el.getAttribute('role') === 'combobox');
  fireEvent.change(cust, { target: { value: 'pay' } });
  await settle(400);
  fireEvent.click(await screen.findByText('Pay Test · pay@example.com'));
  await settle(80);
  const appt = within(dialog).getAllByLabelText('Appointment').find((el) => el.getAttribute('role') === 'combobox');
  fireEvent.mouseDown(appt.closest('.ant-select-selector'));
  await settle();
  const cancelled = await screen.findByText(/cancelled/);
  assert.ok(cancelled.closest('.ant-select-item-option-disabled'), 'a cancelled appointment cannot take a service payment');
  fireEvent.click(await screen.findByText(/\$115\.00 due/));
  await settle();
  assert.equal(within(dialog).getByLabelText('Amount').value, '115.00');
  const method = within(dialog).getAllByLabelText('Paid with').find((el) => el.getAttribute('role') === 'combobox');
  fireEvent.mouseDown(method.closest('.ant-select-selector'));
  await settle();
  assert.ok((await screen.findByText('Cash (switched off)')).closest('.ant-select-item-option-disabled'));
  fireEvent.click(await screen.findByText('Card at the desk'));
  await settle();
  assert.equal(ok.disabled, true, 'still needs the confirmation');
  fireEvent.click(within(dialog).getByRole('checkbox'));
  fireEvent.click(ok);
  await settle(80);
  const sent = requests.filter((r) => r.url === 'paymentAdmin:recordPayment');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].data.customerId, '7');
  assert.equal(sent[0].data.appointmentId, '42');
  assert.equal(sent[0].data.type, 'service');
  assert.equal(sent[0].data.method, 'card');
  assert.equal(sent[0].data.amount, '115.00');
  assert.equal(sent[0].data.confirmed, true);
  assert.match(sent[0].data.idempotencyKey, /^[A-Za-z0-9_-]{16,80}$/);
  assert.ok(!Number.isNaN(Date.parse(sent[0].data.paidAt)));
  assert.ok(requests.filter((r) => r.url === 'paymentAdmin:report').length >= 2, 'the list reloads');
});

test('Add payment: a tip needs no appointment; Other needs a reference', async () => {
  const { requests } = await mount({ onAction: (c) => (c.url === 'paymentAdmin:recordPaymentOptions' ? (c.data.search ? { customers: [{ id: '8', name: 'Rachel Green', contact: '' }] } : { appointments: [] }) : { paymentId: '901' }) });
  fireEvent.click(screen.getByRole('button', { name: 'Add payment' }));
  await settle();
  const dialog = screen.getByRole('dialog');
  fireEvent.change(within(dialog).getAllByLabelText('Customer').find((el) => el.getAttribute('role') === 'combobox'), { target: { value: 'rach' } });
  await settle(400);
  fireEvent.click(await screen.findByText('Rachel Green'));
  await settle(60);
  fireEvent.click(within(dialog).getByText('Tip'));
  assert.ok(within(dialog).getByText('Appointment (optional)'));
  fireEvent.change(within(dialog).getByLabelText('Amount'), { target: { value: '5' } });
  const method = within(dialog).getAllByLabelText('Paid with').find((el) => el.getAttribute('role') === 'combobox');
  fireEvent.mouseDown(method.closest('.ant-select-selector'));
  await settle();
  fireEvent.click((await screen.findAllByText('Other')).find((el) => el.closest('.ant-select-item')));
  await settle();
  fireEvent.click(within(dialog).getByRole('checkbox'));
  const ok = within(dialog).getByRole('button', { name: 'Add payment' });
  assert.equal(ok.disabled, true);
  assert.ok(within(dialog).getByText('Enter a reference.'));
  fireEvent.change(within(dialog).getByLabelText('Reference'), { target: { value: 'Venmo 123' } });
  fireEvent.click(ok);
  await settle(80);
  const sent = requests.find((r) => r.url === 'paymentAdmin:recordPayment').data;
  assert.equal(sent.type, 'tip');
  assert.equal(sent.appointmentId, null);
  assert.equal(sent.reference, 'Venmo 123');
});

test('card disputes: the one needing a response is flagged with its deadline and a Stripe link; all are listed on demand', async () => {
  const due = new Date(Date.now() + 3 * 86400000).toISOString();
  const disputes = {
    open: 1,
    needsResponse: 1,
    items: [
      { id: '1', disputeId: 'dp_open', customerName: 'Pay Test', amountCents: 13900, reasonLabel: 'Fraudulent', status: 'needs_response', statusLabel: 'Needs response', open: true, needsResponse: true, evidenceDueBy: due, daysLeft: 3, feeCents: null, openedAt: '2026-12-12T15:00:00Z', stripeUrl: 'https://dashboard.stripe.com/test/disputes/dp_open' },
      { id: '2', disputeId: 'dp_lost', customerName: 'Rachel Green', amountCents: 6500, reasonLabel: 'Service not received', status: 'lost', statusLabel: 'Lost', open: false, needsResponse: false, evidenceDueBy: null, daysLeft: null, feeCents: 1500, openedAt: '2026-11-02T15:00:00Z', stripeUrl: 'https://dashboard.stripe.com/test/disputes/dp_lost' },
    ],
  };
  const { requests } = await mount({ disputes });
  assert.ok(requests.some((r) => r.url === 'paymentAdmin:disputes'));
  const region = screen.getByRole('region', { name: 'Card disputes' });
  assert.ok(within(region).getByText('1 card dispute needs a response'));
  assert.ok(within(region).getByText(/Pay Test disputed \$139\.00 \(Fraudulent\).*health information/));
  assert.equal(within(region).getAllByRole('link', { name: 'Respond in Stripe' })[0].getAttribute('href'), 'https://dashboard.stripe.com/test/disputes/dp_open');
  assert.equal(within(region).queryByRole('table'), null, 'the list is folded away');
  fireEvent.click(within(region).getByRole('button', { name: 'Show disputes (2, 1 open)' }));
  await settle();
  const table = within(region).getByRole('table');
  assert.ok(within(table).getByText(/\(3 days\)/));
  assert.ok(within(table).getByText('Returned $65.00 + $15.00 fee'));
  assert.ok(within(table).getByText('Lost'));
});

test('a disputed payment shows the dispute instead of a Refund button', async () => {
  const disputedRow = { ...ROWS[1], id: '95', customerName: 'Disputed Customer', refundableCents: 0, refunds: [], dispute: { status: 'needs_response', label: 'Needs response', blocksRefund: true } };
  await mount({ report: { ...REPORT, items: [disputedRow], total: 1 } });
  const row = screen.getByText('Disputed Customer').closest('tr');
  assert.ok(within(row).getByText('Disputed: Needs response'));
  assert.equal(within(row).queryByRole('button', { name: 'Refund' }), null);
});

test('payouts in the range: total, what needs a look, lines with their match, and Sync with Stripe', async () => {
  const payouts = {
    items: [
      {
        id: '1', payoutId: 'po_1', amountCents: 14492, status: 'paid', arrivalDate: '2026-12-11T00:00:00Z', automatic: true, itemized: true, balanced: true, unmatchedCount: 1,
        paymentsCents: 18900, refundsCents: -1000, disputesCents: -1100, feesCents: 2308, otherCents: 0, stripeUrl: 'https://dashboard.stripe.com/test/payouts/po_1',
        lines: [
          { id: 'l1', kind: 'payment', amountCents: 13900, feeCents: 433, netCents: 13467, occurredAt: '2026-12-09T15:00:00Z', customerName: 'Pay Test', matched: true },
          { id: 'l2', kind: 'payment', amountCents: 5000, feeCents: 175, netCents: 4825, occurredAt: '2026-12-09T16:00:00Z', customerName: null, description: 'ch_unknown', matched: false },
        ],
      },
      { id: '2', payoutId: 'po_2', amountCents: 5000, status: 'in_transit', arrivalDate: '2026-12-14T00:00:00Z', automatic: false, itemized: false, balanced: null, unmatchedCount: 0, lines: [], stripeUrl: 'https://dashboard.stripe.com/test/payouts/po_2' },
    ],
  };
  const { requests } = await mount({ payouts, onAction: (c) => (c.url === 'paymentAdmin:syncPayouts' ? { synced: 2 } : {}) });
  const call = requests.find((r) => r.url === 'paymentAdmin:payouts');
  assert.ok(call.data.from && call.data.to, 'asks for the same date range as the list');
  const region = screen.getByRole('region', { name: 'Stripe payouts' });
  assert.ok(within(region).getByText('$194.92 in this range · 1 needs a look'));
  fireEvent.click(within(region).getByRole('button', { name: 'Show payouts to the bank (2)' }));
  await settle();
  assert.ok(within(region).getByText('1 not in the CRM'));
  assert.ok(within(region).getByText('Manual payout (not itemized)'));
  assert.ok(within(region).getByText('On the way'));
  fireEvent.click(within(region).getAllByRole('button', { name: /expand row/i })[0]);
  await settle();
  assert.ok(within(region).getByText('Matched'));
  assert.ok(within(region).getByText('Not found'));
  assert.ok(within(region).getByText('ch_unknown'));
  fireEvent.click(within(region).getByRole('button', { name: 'Sync with Stripe' }));
  await settle(80);
  assert.equal(requests.filter((r) => r.url === 'paymentAdmin:syncPayouts').length, 1);
  assert.equal(requests.filter((r) => r.url === 'paymentAdmin:payouts').length, 2, 'reloads after the sync');
});

test('payouts are hidden from roles the server refuses', async () => {
  const { requests } = await mount({ onAction: (c) => { if (c.url === 'paymentAdmin:payouts') throw Object.assign(new Error('no'), { response: { status: 403 } }); return {}; } });
  assert.ok(requests.some((r) => r.url === 'paymentAdmin:payouts'));
  assert.equal(screen.queryByRole('region', { name: 'Stripe payouts' }), null);
});

test('no disputes: nothing extra on the page', async () => {
  await mount({ disputes: { items: [], open: 0, needsResponse: 0 } });
  assert.equal(screen.queryByRole('region', { name: 'Card disputes' }), null);
});

test('apply helper puts the overview block first and keeps every other block', () => {
  const grid = { props: { rows: { r1: [['tbl']], r2: [['ctl']] }, sizes: { r1: [24], r2: [24] }, rowOrder: ['r1', 'r2'] } };
  const out = layoutWithBlockFirst(grid, 'new');
  assert.deepEqual(out.rowOrder[0], 'overview');
  assert.deepEqual(out.rows.overview, [['new']]);
  assert.deepEqual(out.rows.r1, [['tbl']]);
  assert.deepEqual(out.rowOrder, ['overview', 'r1', 'r2']);
  const again = layoutWithBlockFirst({ props: out }, 'new');
  assert.deepEqual(again.rowOrder, ['overview', 'r1', 'r2'], 'idempotent');
});
