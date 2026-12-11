// Tests for the customer "Packages" panel (scripts/ui/customer-packages.js); no NocoBase needed.
// Run: yarn test:packages-panel

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { installDom } = require('./test-support/jsdom-env');

installDom();

const React = require('react');
const antd = require('antd');
const { act, cleanup, fireEvent, render, screen, waitFor, within } = require('@testing-library/react');
const { panelGrids, PANEL_MARKER } = require('./apply-customer-packages');

const CODE = fs.readFileSync(path.join(__dirname, 'ui', 'customer-packages.js'), 'utf8');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const settle = async (ms = 40) => act(async () => new Promise((r) => setTimeout(r, ms)));
test.afterEach(() => cleanup());

const PKGS = [
  { id: '900', name: 'Facial package of 3', priceCents: 24000, sessions: 3, validityMonths: 12, creditServices: ['Facial'], sellable: true, problems: [] },
  { id: '901', name: 'Lash lift package', priceCents: 29900, sessions: 3, validityMonths: null, creditServices: [], sellable: false, problems: ['Choose the services its credits can be used for (Payment Settings).'] },
];
const BASE = { customerId: '7', cashEnabled: true, linksEnabled: true, packages: PKGS, purchases: [] };

async function mount({ summary = BASE, status, onAction } = {}) {
  const requests = [];
  let element;
  const ctx = {
    libs: { React, antd },
    getVar: async (p) => (p === 'ctx.popup.record' ? { id: 7 } : undefined),
    api: {
      request: async (config) => {
        requests.push(config);
        if (status) throw Object.assign(new Error('denied'), { response: { status } });
        if (config.url === 'packageCredits:summary') return { data: { data: summary } };
        return { data: { data: onAction ? onAction(config) : {} } };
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

const choose = async (label) => {
  const input = screen.getAllByLabelText('Package to sell').find((el) => el.getAttribute('role') === 'combobox');
  fireEvent.mouseDown(input.closest('.ant-select-selector'));
  await settle();
  fireEvent.click(await screen.findByText(label));
  await settle();
};

test('is invisible to roles the server refuses (Staff)', async () => {
  const { view } = await mount({ status: 403 });
  assert.equal(view.container.textContent, '');
});

test('shows remaining credits, expiry and history of a customer’s packages', async () => {
  const summary = { ...BASE, purchases: [{ id: 'p1', packageId: '900', name: 'Facial package of 3', state: 'active', sessions: 3, remaining: 2, used: 1, priceCents: 24000, purchasedAt: '2026-12-11T10:00:00Z', expiresAt: '2027-12-11T10:00:00Z', checkoutUrl: null, uses: [{ id: 'u1', appointmentId: '42', status: 'used', at: '2026-12-11T15:00:00Z' }] }] };
  await mount({ summary });
  assert.ok(screen.getByText('Active'));
  assert.ok(screen.getByText(/2 of 3 left/));
  assert.ok(screen.getByText(/Expires/));
  assert.ok(screen.getByText('Credit history (1)'));
});

test('a cash sale needs the money-received confirmation and sends one key per dialog', async () => {
  const { requests } = await mount({ onAction: () => ({ purchaseId: 'p9', duplicate: false }) });
  await choose('Facial package of 3 – $240.00 (3 sessions)');
  assert.ok(screen.getByText(/Credits for: Facial · valid 12 months/));
  fireEvent.click(screen.getByRole('button', { name: 'Cash received' }));
  await settle();
  const dialog = screen.getByRole('dialog');
  const ok = within(dialog).getByRole('button', { name: 'Record sale' });
  assert.equal(ok.disabled, true);
  fireEvent.click(within(dialog).getByRole('checkbox'));
  fireEvent.click(ok);
  await settle(60);
  const call = requests.find((r) => r.url === 'packageCredits:sell');
  assert.equal(call.data.method, 'cash');
  assert.equal(call.data.packageId, '900');
  assert.equal(call.data.confirmed, true);
  assert.match(call.data.idempotencyKey, /^[A-Za-z0-9_-]{16,80}$/);
});

test('a payment link sale shows the Stripe link once; packages not set up cannot be chosen', async () => {
  const url = 'https://checkout.stripe.com/c/pay/cs_test_p1';
  const { requests } = await mount({ onAction: (c) => (c.data.method === 'link' ? { purchaseId: 'p9', url, name: 'Facial package of 3', amountCents: 24000 } : {}) });
  const input = screen.getAllByLabelText('Package to sell').find((el) => el.getAttribute('role') === 'combobox');
  fireEvent.mouseDown(input.closest('.ant-select-selector'));
  await settle();
  const notReady = await screen.findByText(/Lash lift package .* not set up/);
  assert.ok(notReady.closest('.ant-select-item-option-disabled'), 'packages without services are disabled');
  fireEvent.click(await screen.findByText('Facial package of 3 – $240.00 (3 sessions)'));
  await settle();
  fireEvent.click(screen.getByRole('button', { name: 'Send payment link' }));
  await settle();
  fireEvent.click(await screen.findByRole('button', { name: /OK/ }));
  await settle(60);
  assert.deepEqual(requests.find((r) => r.url === 'packageCredits:sell').data, { customerId: '7', packageId: '900', method: 'link' });
  await waitFor(() => assert.equal(screen.getByLabelText('Package link URL').value, url));
});

test('explains when no package is ready to sell', async () => {
  await mount({ summary: { ...BASE, packages: [PKGS[1]] } });
  assert.ok(screen.getByText(/No package is ready to sell yet/));
});

test('apply helper: finds each customer drawer grid once, skips detached copies, and recognises an existing panel', () => {
  const all = [
    { uid: 'g1', use: 'BlockGridModel', parentId: 'tab1' },
    { uid: 'g0', use: 'BlockGridModel' },
    { uid: 'd0', use: 'DetailsBlockModel', parentId: 'g0', stepParams: { resourceSettings: { init: { collectionName: 'customers' } } } },
    { uid: 'd1', use: 'DetailsBlockModel', parentId: 'g1', stepParams: { resourceSettings: { init: { collectionName: 'customers' } } } },
    { uid: 'j1', use: 'JSBlockModel', parentId: 'g1', stepParams: { jsSettings: { runJs: { code: `// ${PANEL_MARKER} v0` } } } },
  ];
  const found = panelGrids(all);
  assert.equal(found.length, 1);
  assert.equal(found[0].existing.uid, 'j1');
});
