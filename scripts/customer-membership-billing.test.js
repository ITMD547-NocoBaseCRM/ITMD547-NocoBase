// Tests for the customer "Membership billing" panel (scripts/ui/customer-membership-billing.js); no NocoBase needed.
// Run: yarn test:membership-billing

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { installDom } = require('./test-support/jsdom-env');

installDom();

const React = require('react');
const antd = require('antd');
const { act, cleanup, fireEvent, render, screen, waitFor, within } = require('@testing-library/react');
const { panelGrids, PANEL_MARKER } = require('./apply-customer-membership-billing');

const CODE = fs.readFileSync(path.join(__dirname, 'ui', 'customer-membership-billing.js'), 'utf8');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const settle = async (ms = 40) => act(async () => new Promise((r) => setTimeout(r, ms)));
test.afterEach(() => cleanup());

const PLANS = [{ id: '1', name: 'Silver Glow', monthlyCents: 4900, description: '' }, { id: '2', name: 'Gold Radiance', monthlyCents: 8900, description: '' }];
const BASE = { customerId: '7', hasEmail: true, online: true, plans: PLANS, memberships: [], openLinks: [] };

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
        if (config.url === 'membershipBilling:summary') return { data: { data: summary } };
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

test('reads the customer from the popup and offers the plans with their monthly price', async () => {
  const { requests } = await mount();
  assert.deepEqual(requests[0].data, { customerId: '7' });
  assert.ok(screen.getByText('No membership yet'));
  assert.equal(screen.getByRole('button', { name: 'Create membership link' }).disabled, true, 'choose a plan first');
});

test('is invisible to roles the server refuses (Staff)', async () => {
  const { view } = await mount({ status: 403 });
  assert.equal(view.container.textContent, '');
});

test('creating a link asks for confirmation, sends only ids, and shows the Stripe link once with Copy', async () => {
  const url = 'https://checkout.stripe.com/c/pay/cs_test_m1';
  const { requests } = await mount({ onAction: (c) => (c.url === 'membershipBilling:createLink' ? { url, plan: 'Silver Glow', amountCents: 4900, expiresAt: '2026-12-12T18:00:00Z', firstChargeOn: null } : {}) });
  const input = screen.getAllByLabelText('Membership plan').find((el) => el.getAttribute('role') === 'combobox');
  fireEvent.mouseDown(input.closest('.ant-select-selector'));
  await settle();
  fireEvent.click(await screen.findByText('Silver Glow – $49.00/month'));
  await settle();
  fireEvent.click(screen.getByRole('button', { name: 'Create membership link' }));
  await settle();
  assert.ok(screen.getByText(/\$49\.00 every month until cancelled/));
  fireEvent.click(await screen.findByRole('button', { name: /OK/ }));
  await settle(60);
  assert.deepEqual(requests.find((r) => r.url === 'membershipBilling:createLink').data, { customerId: '7', membershipId: '1' });
  await waitFor(() => assert.equal(screen.getByLabelText('Membership link URL').value, url));
  assert.ok(screen.getByText(/first month is charged when the customer finishes/));
});

test('an automatic membership shows its next charge and can be cancelled at the end of the paid month', async () => {
  const summary = { ...BASE, memberships: [{ id: '30', plan: 'Silver Glow', status: 'active', billing: 'stripe', startDate: '2026-12-11', renewalDate: '2027-01-11', endDate: null, cancelAtPeriodEnd: false, paymentProblem: false }] };
  const { requests } = await mount({ summary, onAction: () => ({ cancelAtPeriodEnd: true, endsOn: '2027-01-11' }) });
  assert.ok(screen.getByText('Automatic (Stripe)'));
  assert.ok(screen.getByText(/Next charge/));
  assert.equal(screen.queryByRole('button', { name: /membership link/ }), null, 'one automatic membership at a time');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel at end of month' }));
  await settle();
  assert.ok(screen.getByText(/No more charges\. Benefits continue until .*Nothing is refunded\./));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel membership' }));
  await settle(60);
  assert.deepEqual(requests.find((r) => r.url === 'membershipBilling:cancel').data, { customerMembershipId: '30' });
});

test('a Stripe member gets a customer portal link (ids only) shown once with Copy; manual members have none', async () => {
  const url = 'http://localhost:13000/api/membership/portal?token=abcdefghijklmnopqrstuvwxyz012345';
  const summary = { ...BASE, memberships: [
    { id: '30', plan: 'Silver Glow', status: 'active', billing: 'stripe', startDate: '2026-12-11', renewalDate: '2027-01-17', endDate: null, cancelAtPeriodEnd: false, paymentProblem: false },
    { id: '31', plan: 'Old', status: 'active', billing: 'manual', startDate: '2026-01-01', renewalDate: '2027-01-01', endDate: null, cancelAtPeriodEnd: false, paymentProblem: false },
  ] };
  const { requests } = await mount({ summary, onAction: (c) => (c.url === 'membershipBilling:portalLink' ? { url, expiresAt: '2026-12-24T18:00:00Z' } : {}) });
  assert.equal(screen.getAllByRole('button', { name: 'Portal link' }).length, 1);
  fireEvent.click(screen.getByRole('button', { name: 'Portal link' }));
  await settle(60);
  assert.deepEqual(requests.find((r) => r.url === 'membershipBilling:portalLink').data, { customerMembershipId: '30' });
  assert.ok(screen.getByText(/update their card, download receipts, cancel at the end of the paid month or switch plans/));
  assert.ok(screen.getAllByRole('textbox').some((t) => t.value === url));
  assert.ok(screen.getByRole('button', { name: 'Copy link' }));
});

test('a pending cancellation can be undone; a failed payment is explained', async () => {
  const summary = { ...BASE, memberships: [{ id: '30', plan: 'Silver Glow', status: 'paused', billing: 'stripe', startDate: '2026-12-11', renewalDate: '2027-01-11', endDate: null, cancelAtPeriodEnd: true, paymentProblem: true }] };
  const { requests } = await mount({ summary });
  assert.ok(screen.getByText('Cancels at period end'));
  assert.ok(screen.getByText(/last monthly payment failed/));
  fireEvent.click(screen.getByRole('button', { name: 'Keep membership' }));
  await settle(60);
  assert.ok(requests.find((r) => r.url === 'membershipBilling:resume'));
});

test('a manual member is offered the switch; manual memberships have no cancel button here', async () => {
  const summary = { ...BASE, memberships: [{ id: '31', plan: 'Gold Radiance', status: 'active', billing: 'manual', startDate: '2026-08-05', renewalDate: '2026-12-20', endDate: null, cancelAtPeriodEnd: false, paymentProblem: false }] };
  await mount({ summary });
  assert.ok(screen.getByText('Paid at the desk'));
  assert.ok(screen.getByText(/To switch to automatic monthly billing, send a link/));
  assert.equal(screen.queryByRole('button', { name: /Cancel at end of month/ }), null);
});

test('without Stripe the panel says so instead of offering links', async () => {
  await mount({ summary: { ...BASE, online: false } });
  assert.ok(screen.getByText(/needs Stripe/));
  assert.equal(screen.queryByRole('button', { name: /membership link/ }), null);
});

test('apply helper: finds each customer drawer grid once, skips detached copies, and recognises an existing panel', () => {
  const all = [
    { uid: 'g1', use: 'BlockGridModel', parentId: 'tab1' },
    { uid: 'g0', use: 'BlockGridModel' }, // detached copy: skipped
    { uid: 'd0', use: 'DetailsBlockModel', parentId: 'g0', stepParams: { resourceSettings: { init: { collectionName: 'customers' } } } },
    { uid: 'd1', use: 'DetailsBlockModel', parentId: 'g1', stepParams: { resourceSettings: { init: { collectionName: 'customers' } } } },
    { uid: 'd2', use: 'DetailsBlockModel', parentId: 'g9', stepParams: { resourceSettings: { init: { collectionName: 'appointments' } } } },
    { uid: 'g9', use: 'BlockGridModel', parentId: 'tab9' },
    { uid: 'j1', use: 'JSBlockModel', parentId: 'g1', stepParams: { jsSettings: { runJs: { code: `// ${PANEL_MARKER} v0` } } } },
  ];
  const found = panelGrids(all);
  assert.equal(found.length, 1);
  assert.equal(found[0].grid.uid, 'g1');
  assert.equal(found[0].existing.uid, 'j1');
});
