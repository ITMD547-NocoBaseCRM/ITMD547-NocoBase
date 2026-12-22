// Tests for the front-desk Payments panel (scripts/ui/appointment-payments.js); no running NocoBase needed.
// Run: yarn test:appointment-payments
//
// The JS-block script is evaluated with a stand-in for NocoBase's `ctx` (React, antd, a fake API that records
// requests) and rendered in jsdom with Testing Library, like the other UI-script tests.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { installDom } = require('./test-support/jsdom-env');

installDom();

const React = require('react');
const antd = require('antd');
const { act, cleanup, fireEvent, render, screen, waitFor, within } = require('@testing-library/react');
const { panelGrids, PANEL_MARKER } = require('./apply-appointment-payments');

const CODE = fs.readFileSync(path.join(__dirname, 'ui', 'appointment-payments.js'), 'utf8');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const settle = async (ms = 30) => act(async () => new Promise((r) => setTimeout(r, ms)));
test.afterEach(() => cleanup());

const BASE = {
  appointmentId: '42',
  appointmentStatus: 'scheduled',
  totalKnown: true,
  currency: 'usd',
  totalCents: 13900,
  paidCents: 3000,
  refundedCents: 0,
  netCents: 3000,
  outstandingCents: 10900,
  pendingCents: 0,
  paymentStatus: 'partially_paid',
  payments: [{ id: 'p1', amountCents: 3000, status: 'paid', method: 'cash', type: 'service', provider: 'manual', paidAt: '2026-12-10T16:00:00Z', reference: null, receiptUrl: null, card: null }],
  refunds: [],
  openLinks: [],
  actions: { cash: true, link: true, refund: false },
};

async function mount({ summary = BASE, status, onAction } = {}) {
  const requests = [];
  let element;
  const ctx = {
    libs: { React, antd },
    getVar: async (p) => (p === 'ctx.popup.record' ? { id: 42 } : undefined),
    api: {
      request: async (config) => {
        requests.push(config);
        if (status) throw Object.assign(new Error('denied'), { response: { status } });
        if (config.url === 'appointmentPayments:summary') return { data: { data: summary } };
        const out = onAction ? onAction(config) : {};
        if (out instanceof Error) throw out;
        return { data: { data: out } };
      },
    },
    render: (node) => {
      element = node;
    },
  };
  await new AsyncFunction('ctx', CODE)(ctx);
  const view = element ? render(element) : null;
  await settle();
  return { view, requests };
}

test('shows the balance computed by the server and the desk actions', async () => {
  const { requests } = await mount();
  assert.deepEqual(requests[0], { url: 'appointmentPayments:summary', method: 'post', data: { appointmentId: '42' }, skipNotify: true });
  assert.ok(screen.getByText('Partially paid'));
  assert.ok(screen.getByText('$139.00'));
  assert.ok(screen.getByText('$109.00'));
  assert.ok(screen.getByRole('button', { name: 'Record payment' }));
  assert.ok(screen.getByRole('button', { name: 'Create payment link' }));
  assert.equal(screen.queryByRole('button', { name: 'Refund' }), null, 'no refunds for the front desk');
});

test('is invisible to roles the server refuses (Staff)', async () => {
  const { view } = await mount({ status: 403 });
  assert.equal(view.container.textContent, '');
});

test('recording cash needs the confirmation and sends one idempotency key per dialog', async () => {
  const { requests } = await mount({ onAction: () => ({ paymentId: 'p2', duplicate: false }) });
  fireEvent.click(screen.getByRole('button', { name: 'Record payment' }));
  await settle();
  const dialog = screen.getByRole('dialog');
  assert.equal(within(dialog).getByLabelText('Amount received').value, '109.00', 'prefilled with the outstanding balance');
  const submit = within(dialog).getByRole('button', { name: 'Record payment' });
  assert.equal(submit.disabled, true, 'disabled until the money is confirmed');
  fireEvent.change(within(dialog).getByLabelText('Amount received'), { target: { value: '50.00' } });
  fireEvent.click(within(dialog).getByRole('checkbox'));
  fireEvent.click(submit);
  await settle(60);
  const call = requests.find((r) => r.url === 'appointmentPayments:recordManual');
  assert.equal(call.data.appointmentId, '42');
  assert.equal(call.data.amount, '50.00');
  assert.equal(call.data.method, 'cash');
  assert.equal(call.data.confirmed, true);
  assert.match(call.data.idempotencyKey, /^[A-Za-z0-9_-]{16,80}$/);
  assert.equal(requests.filter((r) => r.url === 'appointmentPayments:summary').length, 2, 'reloads the balance after recording');
});

test('a refused cash payment shows the server message in the dialog', async () => {
  await mount({ onAction: () => Object.assign(new Error('x'), { response: { status: 409, data: { errors: [{ message: 'That is more than the outstanding balance ($109.00).' }] } } }) });
  fireEvent.click(screen.getByRole('button', { name: 'Record payment' }));
  await settle();
  const dialog = screen.getByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Amount received'), { target: { value: '500' } });
  fireEvent.click(within(dialog).getByRole('checkbox'));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Record payment' }));
  await settle(60);
  assert.ok(within(screen.getByRole('dialog')).getByText('That is more than the outstanding balance ($109.00).'));
});

test('a payment link is created after confirmation and shown with a copy button', async () => {
  const url = 'https://checkout.stripe.com/c/pay/cs_test_abc';
  const { requests } = await mount({ onAction: (c) => (c.url === 'appointmentPayments:createLink' ? { attemptId: '9', url, amountCents: 10900, expiresAt: '2026-12-11T16:00:00Z' } : {}) });
  fireEvent.click(screen.getByRole('button', { name: 'Create payment link' }));
  await settle();
  fireEvent.click(await screen.findByRole('button', { name: /OK/ }));
  await settle(60);
  assert.deepEqual(requests.find((r) => r.url === 'appointmentPayments:createLink').data, { appointmentId: '42' }, 'the amount comes from the server');
  await waitFor(() => assert.equal(screen.getByLabelText('Payment link URL').value, url));
  assert.ok(screen.getByRole('button', { name: 'Copy link' }));
});

test('Admin / Manager: a cash refund needs a reason and confirmation; a Stripe refund sends no manual confirmation', async () => {
  const summary = {
    ...BASE,
    paidCents: 16900,
    netCents: 16900,
    outstandingCents: 0,
    paymentStatus: 'paid',
    payments: [
      BASE.payments[0],
      { id: 'p3', amountCents: 13900, status: 'paid', method: 'onlineCard', type: 'service', provider: 'stripe', paidAt: '2026-12-10T17:00:00Z', receiptUrl: 'https://pay.stripe.com/receipts/x', card: 'visa •••• 4242' },
    ],
    refunds: [{ id: 'r1', paymentId: 'p3', amountCents: 1000, status: 'succeeded', reason: 'goodwill', at: '2026-12-10T18:00:00Z' }],
    actions: { cash: true, link: true, refund: true },
  };
  const { requests } = await mount({ summary, onAction: () => ({ refundId: '5', status: 'succeeded' }) });
  assert.equal(screen.queryByRole('button', { name: 'Record payment' }), null, 'nothing owed: no payment buttons');
  assert.ok(screen.getByText('visa •••• 4242'));
  const refundButtons = screen.getAllByRole('button', { name: 'Refund' });
  assert.equal(refundButtons.length, 2);

  // Cash
  fireEvent.click(refundButtons[0]);
  await settle();
  let dialog = screen.getByRole('dialog');
  assert.equal(within(dialog).getByLabelText('Refund amount').value, '30.00');
  const ok = within(dialog).getByRole('button', { name: 'Record refund' });
  fireEvent.change(within(dialog).getByLabelText('Refund reason'), { target: { value: 'Service not done' } });
  fireEvent.click(within(dialog).getByRole('checkbox'));
  assert.equal(ok.disabled, true, 'needs an answer to "still owed?" (no default)');
  fireEvent.click(within(dialog).getByLabelText(/^No – lower what this appointment costs/));
  assert.equal(ok.disabled, false);
  fireEvent.click(ok);
  await settle(60);
  let call = requests.filter((r) => r.url === 'paymentAdmin:refund').pop();
  assert.equal(call.data.paymentId, 'p1');
  assert.equal(call.data.confirmedManual, true);
  assert.equal(call.data.reason, 'Service not done');
  assert.equal(call.data.stillOwed, false);

  // Stripe: remaining refundable is $129.00 after the earlier $10 refund
  fireEvent.click(screen.getAllByRole('button', { name: 'Refund' })[1]);
  await settle();
  dialog = screen.getByRole('dialog');
  assert.equal(within(dialog).getByLabelText('Refund amount').value, '129.00');
  fireEvent.change(within(dialog).getByLabelText('Refund reason'), { target: { value: 'Duplicate booking' } });
  fireEvent.click(within(dialog).getByLabelText(/^Yes – show it as outstanding again/));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Refund through Stripe' }));
  await settle(60);
  call = requests.filter((r) => r.url === 'paymentAdmin:refund').pop();
  assert.equal(call.data.paymentId, 'p3');
  assert.equal('confirmedManual' in call.data, false);
  assert.equal(call.data.stillOwed, true);
});

test('a refund that lowered the price is shown as such, and nothing is outstanding', async () => {
  await mount({ summary: { ...BASE, paidCents: 13900, refundedCents: 1000, netCents: 12900, waivedCents: 1000, outstandingCents: 0, paymentStatus: 'partially_refunded' } });
  assert.ok(screen.getByText('Price lowered by refunds'));
  assert.equal(screen.queryByRole('button', { name: 'Record payment' }), null);
});

test('package credits: use one for a covered service, show it as covered, and give it back with a reason', async () => {
  const summary = {
    ...BASE,
    payments: [],
    paidCents: 0,
    netCents: 0,
    outstandingCents: 13900,
    paymentStatus: 'unpaid',
    credits: [
      { lineId: 'l1', serviceId: '21', serviceName: 'Facial', priceCents: 7500, covered: null, options: [{ purchaseId: 'p1', name: 'Facial package of 3', remaining: 3, expiresAt: null }] },
      { lineId: 'l2', serviceId: '22', serviceName: 'Wax', priceCents: 6400, covered: null, options: [] },
    ],
  };
  const { requests } = await mount({ summary, onAction: () => ({ useId: 'u1', remaining: 2 }) });
  const group = screen.getByRole('group', { name: 'Package credits' });
  assert.equal(within(group).queryByText(/Wax/), null, 'lines without credits are not listed');
  fireEvent.click(within(group).getByRole('button', { name: 'Use Facial package of 3 credit (3 left)' }));
  await settle();
  assert.ok(screen.getByText(/2 credits left afterwards/));
  fireEvent.click(await screen.findByRole('button', { name: /OK/ }));
  await settle(60);
  assert.deepEqual(requests.find((r) => r.url === 'packageCredits:use').data, { appointmentId: '42', lineId: 'l1', purchaseId: 'p1' });
  cleanup();

  const covered = { ...summary, appointmentStatus: 'noShow', coveredCents: 7500, outstandingCents: 6400, credits: [{ ...summary.credits[0], covered: { useId: 'u1', purchaseId: 'p1', name: 'Facial package of 3' }, options: [] }] };
  const second = await mount({ summary: covered, onAction: () => ({}) });
  assert.ok(screen.getByText('Covered by package credits'));
  assert.ok(screen.getByText('Covered by Facial package of 3'));
  assert.ok(screen.getByText(/No-show: the package credit stays used/));
  fireEvent.click(screen.getByRole('button', { name: 'Give credit back' }));
  await settle();
  const dialog = screen.getByRole('dialog');
  assert.equal(within(dialog).getByLabelText('Reason for giving the credit back').value, 'No-show: not charged');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Give credit back' }));
  await settle(60);
  assert.deepEqual(second.requests.find((r) => r.url === 'packageCredits:giveBack').data, { useId: 'u1', reason: 'No-show: not charged' });
});

test('a cancelled appointment offers no payment actions and flags a paid amount for review', async () => {
  await mount({ summary: { ...BASE, appointmentStatus: 'cancelled', outstandingCents: 0 } });
  assert.equal(screen.queryByRole('button', { name: 'Record payment' }), null);
  assert.equal(screen.queryByRole('button', { name: /payment link/ }), null);
  assert.ok(screen.getByText(/cancelled and \$30\.00 was paid/));
});

test('an unpriced appointment allows cash but not links, and says why', async () => {
  await mount({ summary: { ...BASE, totalKnown: false, totalCents: 0, outstandingCents: 0, paymentStatus: 'unpaid', payments: [], paidCents: 0, netCents: 0 } });
  assert.ok(screen.getByRole('button', { name: 'Record payment' }));
  assert.equal(screen.queryByRole('button', { name: /payment link/ }), null);
  assert.ok(screen.getByText(/have no price/));
});

test('apply helper: finds each appointment Details drawer grid once and recognises an existing panel', () => {
  const all = [
    { uid: 'g1', use: 'BlockGridModel' },
    { uid: 'g2', use: 'BlockGridModel' },
    { uid: 'd1', use: 'DetailsBlockModel', parentId: 'g1', stepParams: { resourceSettings: { init: { collectionName: 'appointments' } } } },
    { uid: 'd2', use: 'DetailsBlockModel', parentId: 'g1', stepParams: { resourceSettings: { init: { collectionName: 'appointments' } } } },
    { uid: 'd3', use: 'DetailsBlockModel', parentId: 'g2', stepParams: { resourceSettings: { init: { collectionName: 'customers' } } } },
    { uid: 'j1', use: 'JSBlockModel', parentId: 'g1', stepParams: { jsSettings: { runJs: { code: `// ${PANEL_MARKER} v0` } } } },
  ];
  const found = panelGrids(all);
  assert.equal(found.length, 1);
  assert.equal(found[0].grid.uid, 'g1');
  assert.equal(found[0].existing.uid, 'j1');
});

test('card reader: send the balance to a simulated reader, follow it, approved card closes with success', async () => {
  let outcome = 'waiting';
  const readers = { testMode: true, readers: [{ id: 'tmr_1', label: 'Front desk', status: 'online', simulated: true, busy: false }, { id: 'tmr_2', label: 'Back room', status: 'offline', simulated: false, busy: false }] };
  const { requests } = await mount({
    onAction: (c) => {
      if (c.url === 'cardReaders:list') return readers;
      if (c.url === 'cardReaders:charge') return { attemptId: '77', amountCents: 10900 };
      if (c.url === 'cardReaders:simulateTap') { outcome = 'succeeded'; return { ok: true }; }
      if (c.url === 'cardReaders:status') return { outcome };
      return {};
    },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Charge on card reader' }));
  await settle();
  const dialog = screen.getByRole('dialog');
  assert.ok(within(dialog).getByLabelText(/Back room · offline/).disabled, 'an offline reader cannot be chosen');
  assert.equal(within(dialog).getByLabelText('Amount to charge').value, '109.00');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Send to reader' }));
  await settle();
  const charge = requests.find((r) => r.url === 'cardReaders:charge').data;
  assert.equal(charge.appointmentId, '42');
  assert.equal(charge.readerId, 'tmr_1');
  assert.equal(charge.amount, '109.00');
  assert.match(charge.idempotencyKey, /^[A-Za-z0-9_-]{16,80}$/);
  assert.ok(within(dialog).getByText('Waiting for the card on Front desk: $109.00'));
  assert.equal(within(dialog).queryByRole('button', { name: 'Close' }), null, 'cannot walk away while the reader waits');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Simulate approved card' }));
  await settle(2300);
  assert.ok(within(dialog).getByText('$109.00 paid on the card reader.'));
  assert.ok(requests.filter((r) => r.url === 'appointmentPayments:summary').length >= 2, 'the panel reloads');
});

test('card reader: a declined card says nothing was charged and Try again uses a new key; Cancel stops it', async () => {
  let outcome = 'waiting';
  const { requests } = await mount({
    onAction: (c) => {
      if (c.url === 'cardReaders:list') return { testMode: true, readers: [{ id: 'tmr_1', label: 'Front desk', status: 'online', simulated: true, busy: false }] };
      if (c.url === 'cardReaders:charge') return { attemptId: String(requests.filter((r) => r.url === 'cardReaders:charge').length), amountCents: 10900 };
      if (c.url === 'cardReaders:simulateTap') { outcome = c.data.decline ? 'failed' : 'succeeded'; return { ok: true }; }
      if (c.url === 'cardReaders:status') return outcome === 'failed' ? { outcome, message: 'Your card was declined.' } : { outcome };
      if (c.url === 'cardReaders:cancel') return { outcome: 'cancelled' };
      return {};
    },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Charge on card reader' }));
  await settle();
  const dialog = screen.getByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Send to reader' }));
  await settle();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Simulate declined card' }));
  await settle(2300);
  assert.ok(within(dialog).getByText('Your card was declined.'));
  assert.ok(within(dialog).getByText('Nothing was charged.'));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
  await settle();
  outcome = 'waiting';
  fireEvent.click(within(dialog).getByRole('button', { name: 'Send to reader' }));
  await settle();
  const keys = requests.filter((r) => r.url === 'cardReaders:charge').map((r) => r.data.idempotencyKey);
  assert.equal(keys.length, 2);
  assert.notEqual(keys[0], keys[1]);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel payment' }));
  await settle();
  assert.equal(requests.find((r) => r.url === 'cardReaders:cancel').data.attemptId, '2');
  assert.ok(within(dialog).getByText('Payment cancelled. Nothing was charged.'));
});

test('card reader: not offered for a cancelled appointment or when nothing is owed', async () => {
  await mount({ summary: { ...BASE, outstandingCents: 0, paymentStatus: 'paid', paidCents: 13900, netCents: 13900 } });
  assert.equal(screen.queryByRole('button', { name: 'Charge on card reader' }), null);
  cleanup();
  await mount({ summary: { ...BASE, appointmentStatus: 'cancelled' } });
  assert.equal(screen.queryByRole('button', { name: 'Charge on card reader' }), null);
});
