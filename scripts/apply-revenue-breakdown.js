// Statistics → Earnings: adds the "Revenue breakdown" block (scripts/ui/revenue-breakdown.js) below the earnings chart,
// and corrects the refund rule of the existing Statistics blocks (BW-STATS). Idempotent.
//
// Usage: yarn apply:revenue-breakdown [--check]
// (also applies the Statistics fixes described below to every BW-STATS block)
//
// Refund rule fix: the BW-STATS blocks counted only `paid` rows of type refund as money returned. Refunds made since
// Stripe payments (status `refunded`, negative amount) counted as 0, so Earnings stayed too high after a refund.
// Their bwContribution() is replaced with the rule the server uses (payments/revenue.ts moneyOf): a row of type
// refund, or with a negative amount, is money returned whether it is `paid` (older sample rows) or `refunded`.
// The original code of every block that is changed is written to scripts/backups/statistics-blocks.backup.json
// first (only when that file does not exist yet, so the first original is kept).
//
// Hour fix: the blocks ask payments:query for hour labels with 'X-Timezone: +00:00' and read them as UTC, but the
// app sends the browser's offset instead, so every payment was placed 6 hours early (midnight–6 a.m. payments on the
// previous day). fixHourOffset() makes them read the offset the request was actually sent with.
//
// --check reports what would change and writes nothing. Same credentials and target rules as the other apply
// scripts (.env: NOCOBASE_API_TOKEN or INIT_ROOT_EMAIL/INIT_ROOT_PASSWORD; NOCOBASE_API_URL).

const fs = require('fs');
const path = require('path');

const BLOCK_MARKER = 'BW-REVENUE breakdown';
const BLOCK_TITLE = 'Revenue breakdown';
const STATS_MARKER = 'BW-STATS v';
const BACKUP = path.join(__dirname, 'backups', 'statistics-blocks.backup.json');
const readCode = () => fs.readFileSync(path.join(__dirname, 'ui', 'revenue-breakdown.js'), 'utf8');
const codeOf = (m) => String(m?.stepParams?.jsSettings?.runJs?.code || '');

const OLD_RULE = `//   status 'paid', type other than 'refund'  -> + amount, counted as a revenue transaction
//   status 'paid', type 'refund'             -> − |amount| (money returned), not a transaction
//   status 'refunded'                        -> 0 (the payment was reversed in full)
//   status 'pending' / 'failed' / other      -> 0
const bwContribution = (e) => {
  const amt = Number(e.amount) || 0;
  if (e.status !== 'paid') return { net: 0, gross: 0, refunds: 0, tx: 0 };
  if (e.paymentType === 'refund') return { net: -Math.abs(amt), gross: 0, refunds: Math.abs(amt), tx: 0 };
  return { net: amt, gross: amt, refunds: 0, tx: Number(e.count == null ? 1 : e.count) || 0 };
};`;
const NEW_RULE = `//   status 'paid', type other than 'refund', amount > 0  -> + amount, counted as a revenue transaction
//   status 'paid' or 'refunded', type 'refund' or amount < 0 -> − |amount| (money returned), not a transaction
//     (Stripe and desk refunds are separate 'refunded' rows with a negative amount; older sample refunds are 'paid')
//   status 'refunded', other type, amount > 0       -> 0 (older record: the payment was reversed in full)
//   status 'pending' / 'failed' / other             -> 0
// Same rule as the Payments overview and the Revenue breakdown (server: payments/revenue.ts moneyOf).
const bwContribution = (e) => {
  const amt = Number(e.amount) || 0;
  if (e.status !== 'paid' && e.status !== 'refunded') return { net: 0, gross: 0, refunds: 0, tx: 0 };
  if (e.paymentType === 'refund' || amt < 0) return { net: -Math.abs(amt), gross: 0, refunds: Math.abs(amt), tx: 0 };
  if (e.status !== 'paid') return { net: 0, gross: 0, refunds: 0, tx: 0 };
  return { net: amt, gross: amt, refunds: 0, tx: Number(e.count == null ? 1 : e.count) || 0 };
};`;

/** Replaces the old refund rule; returns null when the code has neither rule (unknown version). */
function fixRefundRule(code) {
  if (code.includes(NEW_RULE)) return code;
  if (!code.includes(OLD_RULE)) return null;
  return code.replace(OLD_RULE, NEW_RULE);
}

const HELPER_ANCHOR = 'const BW_QUERY_LIMIT = 20000;\n';
const HELPER = `const BW_QUERY_LIMIT = 20000;
// Hour labels come back in the time zone the request was actually sent with. The app can replace the
// 'X-Timezone: +00:00' asked for below with the browser's offset, so read the offset that was sent and convert from it.
const bwSentOffsetMs = (res) => {
  const hdr = res && res.config && res.config.headers;
  const raw = hdr ? (typeof hdr.get === 'function' ? hdr.get('X-Timezone') : hdr['X-Timezone'] || hdr['x-timezone']) : null;
  const m = /^([+-])(\\d{2}):?(\\d{2})$/.exec(String(raw || '+00:00').trim());
  return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60000 : 0;
};
`;
const EDITS = [
  // Earnings: one query
  [`  }).then((res) => {
    const rows = (res && res.data && res.data.data) || [];
    if (rows.length >= BW_QUERY_LIMIT) throw new Error('Too much data for this range. Choose a shorter range.');
    return rows.map((r) => {`, `  }).then((res) => {
    const rows = (res && res.data && res.data.data) || [];
    if (rows.length >= BW_QUERY_LIMIT) throw new Error('Too much data for this range. Choose a shorter range.');
    const sentOffset = bwSentOffsetMs(res);
    return rows.map((r) => {`],
  [`      return { ts: Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4]), amount: Number(r.amount) || 0, count: Number(r.count) || 0, status: r.status, paymentType: r.paymentType };`,
   `      return { ts: Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4]) - sentOffset, amount: Number(r.amount) || 0, count: Number(r.count) || 0, status: r.status, paymentType: r.paymentType };`],
];
const STAFF_EDITS = [
  [`const bwHourRow = (r) => {`, `const bwHourRow = (r, sentOffset = 0) => {`],
  [`  return { ts: Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4]), amount: Number(r.amount) || 0, count: Number(r.count) || 0, status: r.status, paymentType: r.paymentType, staffId: r.staffId == null ? null : r.staffId };`,
   `  return { ts: Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4]) - sentOffset, amount: Number(r.amount) || 0, count: Number(r.count) || 0, status: r.status, paymentType: r.paymentType, staffId: r.staffId == null ? null : r.staffId };`],
  [`    .then((res) => { const rows = (res && res.data && res.data.data) || []; if (rows.length >= BW_QUERY_LIMIT) throw new Error('Too much data for this range. Choose a shorter range.'); return rows; });`,
   `    .then((res) => { const rows = (res && res.data && res.data.data) || []; if (rows.length >= BW_QUERY_LIMIT) throw new Error('Too much data for this range. Choose a shorter range.'); rows.sentOffset = bwSentOffsetMs(res); return rows; });`],
  [`pays: pays.map(bwHourRow), noAppt: noAppt.map(bwHourRow)`,
   `pays: pays.map((r) => bwHourRow(r, pays.sentOffset)), noAppt: noAppt.map((r) => bwHourRow(r, noAppt.sentOffset))`],
];
const MARK = 'const bwSentOffsetMs = (res) => {';

/** Returns the fixed code, the same code when already fixed, or null when the code is not a known version. */
function fixHourOffset(code) {
  if (code.includes(MARK)) return code;
  const once = (c, [a, b]) => (c.split(a).length === 2 ? c.replace(a, b) : null);
  let out = once(code, [HELPER_ANCHOR, HELPER]);
  if (!out) return null;
  for (const e of EDITS) { out = once(out, e); if (!out) return null; }
  if (out.includes('const bwHourRow = (r) => {')) for (const e of STAFF_EDITS) { out = once(out, e); if (!out) return null; }
  if (/Date\.UTC\(\+m\[1\], \+m\[2\] - 1, \+m\[3\], \+m\[4\]\)(?! - sentOffset)/.test(out)) return null; // every hour label converted
  return out;
}

/** Both Statistics fixes; null when the code is not a known version. */
function fixStatsCode(code) {
  const a = fixRefundRule(code);
  return a === null ? null : fixHourOffset(a);
}

/** Statistics blocks, and the grids of the Earnings tabs (the BW-STATS block that shows earnings) with any existing breakdown. */
function targetsOf(all) {
  const byUid = new Map(all.map((m) => [m.uid, m]));
  const stats = all.filter((m) => m.use === 'JSBlockModel' && codeOf(m).includes(STATS_MARKER) && m.parentId && byUid.get(m.parentId)?.parentId);
  const earnings = stats.filter((m) => /const BW_VIEW = 'earnings';/.test(codeOf(m)));
  const grids = Array.from(new Set(earnings.map((m) => m.parentId))).map((uid) => ({
    grid: byUid.get(uid),
    stats: earnings.find((m) => m.parentId === uid),
    existing: all.find((m) => m.parentId === uid && m.use === 'JSBlockModel' && codeOf(m).includes(BLOCK_MARKER)) || null,
  }));
  return { stats, grids };
}

/** Grid rows with the breakdown directly below the earnings block. */
function layoutBelow(grid, statsUid, blockUid) {
  const g = grid?.stepParams?.gridSettings?.grid;
  if (!g?.rows || !g.rowOrder) return null;
  const rows = {};
  const sizes = {};
  for (const [k, v] of Object.entries(g.rows)) {
    const cells = v.map((col) => col.filter((u) => u !== blockUid));
    if (cells.some((c) => c.length)) {
      rows[k] = cells.filter((c) => c.length);
      sizes[k] = (g.sizes?.[k] || []).slice(0, rows[k].length);
    }
  }
  const order = g.rowOrder.filter((k) => rows[k]);
  const at = order.findIndex((k) => rows[k].some((c) => c.includes(statsUid)));
  const key = 'bwRevenueRow';
  rows[key] = [[blockUid]];
  sizes[key] = [24];
  order.splice(at < 0 ? order.length : at + 1, 0, key);
  return { rows, sizes, rowOrder: order };
}

async function main() {
  const { createClient, formatErrors } = require('./nocobase-api');
  const check = process.argv.includes('--check');
  const client = await createClient();
  const fail = (what, result) => new Error(`${what} failed (${result.status}):\n${formatErrors(result.json)}`);
  const all = [];
  for (let page = 1; page <= 20; page += 1) {
    const result = await client.request(`flowModels:list?pageSize=1000&page=${page}`);
    if (!result.ok) throw fail('flowModels:list', result);
    const rows = result.json?.data || [];
    all.push(...rows);
    if (rows.length < 1000) break;
  }
  const { stats, grids } = targetsOf(all);
  if (!grids.length) throw new Error('No Statistics → Earnings block found');

  const report = { rule: [], breakdown: [] };
  const toFix = stats.map((m) => ({ m, fixed: fixStatsCode(codeOf(m)) }));
  const unknown = toFix.filter((x) => x.fixed === null).map((x) => x.m.uid);
  const changing = toFix.filter((x) => x.fixed !== null && x.fixed !== codeOf(x.m));
  if (!check && changing.length && !fs.existsSync(BACKUP)) {
    fs.mkdirSync(path.dirname(BACKUP), { recursive: true });
    fs.writeFileSync(BACKUP, `${JSON.stringify(changing.map(({ m }) => ({ uid: m.uid, parentId: m.parentId, code: codeOf(m) })), null, 2)}\n`);
  }
  for (const { m, fixed } of toFix) {
    if (fixed === null) report.rule.push({ block: m.uid, status: 'unknown version (left alone)' });
    else if (fixed === codeOf(m)) report.rule.push({ block: m.uid, status: 'up to date' });
    else if (check) report.rule.push({ block: m.uid, status: 'outdated (would fix)' });
    else {
      const stepParams = { ...m.stepParams, jsSettings: { ...m.stepParams.jsSettings, runJs: { ...m.stepParams.jsSettings.runJs, code: fixed } } };
      const updated = await client.request(`flowModels:update?filterByTk=${m.uid}`, { method: 'POST', body: { stepParams } });
      if (!updated.ok) throw fail(`flowModels:update ${m.uid}`, updated);
      report.rule.push({ block: m.uid, status: 'fixed' });
    }
  }

  const code = readCode();
  for (const { grid, stats: statsBlock, existing } of grids) {
    if (existing && codeOf(existing) === code) report.breakdown.push({ grid: grid.uid, status: 'up to date', block: existing.uid });
    else if (check) report.breakdown.push({ grid: grid.uid, status: existing ? 'outdated (would refresh)' : 'missing (would add)' });
    else if (existing) {
      const stepParams = { ...existing.stepParams, jsSettings: { ...(existing.stepParams?.jsSettings || {}), runJs: { ...(existing.stepParams?.jsSettings?.runJs || {}), version: 'v2', code } } };
      const updated = await client.request(`flowModels:update?filterByTk=${existing.uid}`, { method: 'POST', body: { stepParams } });
      if (!updated.ok) throw fail(`flowModels:update ${existing.uid}`, updated);
      report.breakdown.push({ grid: grid.uid, status: 'refreshed', block: existing.uid });
    } else {
      const added = await client.request('flowSurfaces:addBlock', { method: 'POST', body: { target: { uid: grid.uid }, type: 'jsBlock', settings: { title: BLOCK_TITLE, version: 'v2', code } } });
      if (!added.ok) throw fail(`flowSurfaces:addBlock on ${grid.uid}`, added);
      const uid = added.json?.data?.uid;
      const fresh = await client.request(`flowModels:findOne?uid=${grid.uid}`);
      const layout = layoutBelow(fresh.json?.data, statsBlock.uid, uid);
      if (layout) {
        const set = await client.request('flowSurfaces:setLayout', { method: 'POST', body: { target: { uid: grid.uid }, ...layout } });
        if (!set.ok) throw fail(`flowSurfaces:setLayout on ${grid.uid}`, set);
      }
      report.breakdown.push({ grid: grid.uid, status: 'added', block: uid });
    }
  }
  console.log(JSON.stringify({ status: unknown.length ? 'partial' : 'ok', mode: check ? 'check' : 'apply', target: client.baseUrl, ...report }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Revenue breakdown apply failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { BLOCK_MARKER, NEW_RULE, OLD_RULE, fixHourOffset, fixRefundRule, fixStatsCode, layoutBelow, readCode, targetsOf };
