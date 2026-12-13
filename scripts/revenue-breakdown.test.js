// Tests for Statistics → Earnings → "Revenue breakdown" (scripts/ui/revenue-breakdown.js) and its apply helpers.
// No NocoBase needed. Run: yarn test:revenue-breakdown

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { installDom } = require('./test-support/jsdom-env');

installDom();

const React = require('react');
const antd = require('antd');
const { act, cleanup, fireEvent, render, screen, within } = require('@testing-library/react');
const { fixRefundRule, fixStatsCode, layoutBelow, targetsOf, OLD_RULE, NEW_RULE, BLOCK_MARKER } = require('./apply-revenue-breakdown');

const CODE = fs.readFileSync(path.join(__dirname, 'ui', 'revenue-breakdown.js'), 'utf8');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const settle = async (ms = 60) => act(async () => new Promise((r) => setTimeout(r, ms)));
test.afterEach(() => cleanup());

const sum = (o) => ({ receivedCents: 0, refundedCents: 0, netCents: 0, payments: 0, refunds: 0, ...o });
const DATA = {
  start: '2026-12-01',
  end: '2026-12-11',
  currency: 'USD',
  grouping: 'day',
  totals: { ...sum({ receivedCents: 46300, refundedCents: 30900, netCents: 15400, payments: 3, refunds: 2 }), feesCents: 433, feesMissing: 1, netAfterFeesCents: 14967 },
  categories: [
    { key: 'services', label: 'Services and deposits', ...sum({ receivedCents: 13900, refundedCents: 1000, netCents: 12900, payments: 1, refunds: 1 }), shareOfNet: 83.8 },
    { key: 'tips', label: 'Tips', ...sum({ receivedCents: 2500, netCents: 2500, payments: 1 }), shareOfNet: 16.2 },
    { key: 'memberships', label: 'Memberships', ...sum({}), shareOfNet: 0 },
    { key: 'packages', label: 'Packages', ...sum({ receivedCents: 29900, refundedCents: 29900, payments: 1, refunds: 1 }), shareOfNet: 0 },
    { key: 'other', label: 'Other', ...sum({}), shareOfNet: 0 },
  ],
  methods: [
    { key: 'online', label: 'Card online (Stripe)', ...sum({ receivedCents: 43800, refundedCents: 30900, netCents: 12900, payments: 2, refunds: 2 }), shareOfNet: 83.8 },
    { key: 'cash', label: 'Cash', ...sum({ receivedCents: 2500, netCents: 2500, payments: 1 }), shareOfNet: 16.2 },
  ],
  periods: [
    { key: '2026-12-01', netCents: 2500, byCategory: { services: 0, tips: 2500, memberships: 0, packages: 0, other: 0 } },
    { key: '2026-12-10', netCents: 12900, byCategory: { services: 12900, tips: 0, memberships: 0, packages: 0, other: 0 } },
  ],
};

async function mount({ data = DATA, status } = {}) {
  const requests = [];
  let element;
  const ctx = {
    libs: { React, antd },
    api: {
      request: async (config) => {
        requests.push(config);
        if (status) throw Object.assign(new Error('denied'), { response: { status } });
        return { data: { data } };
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

test('is invisible to roles the server refuses (Receptionist, Staff)', async () => {
  const { view } = await mount({ status: 403 });
  assert.equal(view.container.textContent, '');
});

test('asks the server for this month (the server applies the salon time zone) and shows totals, fees and the split', async () => {
  const { requests } = await mount();
  assert.deepEqual(requests.map((r) => r.url), ['paymentAdmin:revenue'], 'no direct collection access');
  assert.deepEqual(requests[0].data, { preset: 'thisMonth' });
  assert.ok(screen.getByText('Dec 1, 2026 – Dec 11, 2026'));
  assert.ok(screen.getByText('$154.00'));
  assert.ok(screen.getByText('1 fee not known yet'));
  assert.ok(screen.getByText('$149.67'));
  const cats = screen.getByRole('region', { name: 'Net revenue by category' });
  const items = within(cats).getAllByRole('listitem').map((li) => li.textContent);
  assert.equal(items.length, 3, 'categories with no money are not listed');
  assert.match(items[0], /^Services and deposits\$129\.0083\.8%/);
  assert.match(items[2], /Packages\$0\.00.*Received \$299\.00 · refunded \$299\.00/);
  assert.ok(within(cats).getByLabelText(/Tips: net \$25\.00, 16\.2% of net revenue/));
});

test('the table view lists net revenue per day by category', async () => {
  await mount();
  fireEvent.click(screen.getByRole('button', { name: 'Show net revenue by day' }));
  await settle();
  const table = screen.getByRole('table');
  assert.ok(within(table).getByText('Tue, Dec 1'));
  assert.equal(within(table).getAllByText('$129.00').length, 2);
});

test('changing the range asks again; a custom range must be valid', async () => {
  const { requests } = await mount();
  fireEvent.click(screen.getByText('Last month'));
  await settle();
  assert.deepEqual(requests.map((r) => r.data), [{ preset: 'thisMonth' }, { preset: 'lastMonth' }]);
  fireEvent.click(screen.getByText('Custom'));
  await settle();
  assert.ok(screen.getByText('Choose a start date and an end date.'));
  fireEvent.change(screen.getByLabelText('Start date'), { target: { value: '2026-12-10' } });
  fireEvent.change(screen.getByLabelText('End date'), { target: { value: '2026-12-01' } });
  await settle();
  assert.ok(screen.getByText('The start date must be on or before the end date.'));
  fireEvent.change(screen.getByLabelText('End date'), { target: { value: '2026-12-11' } });
  await settle();
  assert.deepEqual(requests.pop().data, { start: '2026-12-10', end: '2026-12-11' });
  assert.equal(requests.filter((r) => r.data.start === '2026-12-10' && r.data.end === '2026-12-01').length, 0, 'an invalid range is not sent');
});

test('empty range', async () => {
  await mount({ data: { ...DATA, totals: { ...DATA.totals, payments: 0, refunds: 0 } } });
  assert.ok(screen.getByText('No payments or refunds in this range.'));
});

test('refund rule fix: Stripe refunds (refunded, negative) now count as money returned', () => {
  const block = `const BW_VIEW = 'earnings';\n${OLD_RULE}\nreturn bwContribution;`;
  const fixed = fixRefundRule(block);
  assert.equal(fixRefundRule(fixed), fixed, 'idempotent');
  assert.equal(fixRefundRule('// something else'), null);
  const oldFn = new Function(`${OLD_RULE}\nreturn bwContribution;`)();
  const newFn = new Function(`${NEW_RULE}\nreturn bwContribution;`)();
  const stripeRefund = { status: 'refunded', paymentType: 'refund', amount: -299, count: 1 };
  assert.deepEqual(oldFn(stripeRefund), { net: 0, gross: 0, refunds: 0, tx: 0 }, 'the bug');
  assert.deepEqual(newFn(stripeRefund), { net: -299, gross: 0, refunds: 299, tx: 0 });
  // Unchanged cases.
  for (const e of [
    { status: 'paid', paymentType: 'service', amount: 100, count: 2 },
    { status: 'paid', paymentType: 'refund', amount: 20, count: 1 },
    { status: 'refunded', paymentType: 'deposit', amount: 30, count: 1 },
    { status: 'pending', paymentType: 'service', amount: 70, count: 1 },
  ]) assert.deepEqual(newFn(e), oldFn(e), JSON.stringify(e));
});

test('apply helpers: find the Earnings grids and put the breakdown right below the chart', () => {
  const stats = (uid, parentId, view) => ({ uid, parentId, use: 'JSBlockModel', stepParams: { jsSettings: { runJs: { code: `// BW-STATS v5\nconst BW_VIEW = '${view}';` } } } });
  const all = [
    { uid: 'tab', use: 'RouteModel' },
    { uid: 'g1', use: 'BlockGridModel', parentId: 'tab', stepParams: { gridSettings: { grid: { rows: { a: [['s1']], z: [['x']] }, sizes: { a: [24], z: [24] }, rowOrder: ['a', 'z'] } } } },
    { uid: 'g2', use: 'BlockGridModel', parentId: 'tab' },
    { uid: 'gDetached', use: 'BlockGridModel' },
    stats('s1', 'g1', 'earnings'),
    stats('s2', 'g2', 'staff'),
    stats('s0', 'gDetached', 'earnings'),
    { uid: 'b1', use: 'JSBlockModel', parentId: 'g1', stepParams: { jsSettings: { runJs: { code: `// ${BLOCK_MARKER} v0` } } } },
  ];
  const t = targetsOf(all);
  assert.deepEqual(t.stats.map((m) => m.uid).sort(), ['s1', 's2']);
  assert.equal(t.grids.length, 1);
  assert.equal(t.grids[0].existing.uid, 'b1');
  const layout = layoutBelow(all[1], 's1', 'new');
  assert.deepEqual(layout.rowOrder, ['a', 'bwRevenueRow', 'z']);
  assert.deepEqual(layout.rows.bwRevenueRow, [['new']]);
});

test('hour fix: every saved Statistics block patches once, still compiles, and reads hours in the offset actually sent', async () => {
  const blocks = JSON.parse(fs.readFileSync(path.join(__dirname, 'backups', 'statistics-blocks.backup.json'), 'utf8'));
  assert.equal(blocks.length, 7);
  for (const b of blocks) {
    const fixed = fixStatsCode(b.code);
    assert.ok(fixed, `${b.uid} is a known version`);
    assert.equal(fixStatsCode(fixed), fixed, `${b.uid} idempotent`);
    assert.doesNotMatch(fixed, /Date\.UTC\(\+m\[1\], \+m\[2\] - 1, \+m\[3\], \+m\[4\]\)(?! - sentOffset)/, `${b.uid} converts every hour label`);
    assert.doesNotThrow(() => new AsyncFunction('ctx', fixed), `${b.uid} compiles`);
  }
  // Run the patched Earnings query: the server labelled the 00:22 Chicago membership "2026-12-11 00" because the
  // request went out with -06:00. It must land at 06:00 UTC (Dec 11 in Chicago), not 00:00 UTC (Dec 10).
  const earnings = fixStatsCode(blocks.find((b) => b.uid === 'iig74ux0m0u').code);
  const start = earnings.indexOf('const BW_QUERY_LIMIT');
  const end = earnings.indexOf('// One row per customer');
  const run = (sent) => {
    const ctx = { api: { request: async (config) => ({ config: { ...config, headers: { ...config.headers, 'X-Timezone': sent } }, data: { data: [{ hour: '2026-12-11 00', amount: 49, count: 1, status: 'paid', paymentType: 'membership' }] } }) } };
    const window = {};
    return new Function('ctx', 'window', `${earnings.slice(start, end)}\nreturn bwFetchEntries(1, 2);`)(ctx, window);
  };
  assert.equal(new Date((await run('-06:00'))[0].ts).toISOString(), '2026-12-11T06:00:00.000Z');
  assert.equal(new Date((await run('+00:00'))[0].ts).toISOString(), '2026-12-11T00:00:00.000Z', 'still right if the header is kept');
  assert.equal(new Date((await run('-0500'))[0].ts).toISOString(), '2026-12-11T05:00:00.000Z');
});
