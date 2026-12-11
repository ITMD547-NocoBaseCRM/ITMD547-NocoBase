// Adds the "Payments overview" block (scripts/ui/payments-management.js) to the top of the Payments page, or
// refreshes its code. Idempotent. Other blocks are left in place below it; on this installation the page's earlier
// toolbar, row controls and raw payments table (with Add / Edit / Delete) were removed on 2026-12-10 so the overview
// is the only view (backup: scripts/backups/payments-page-blocks.backup.json).
//
// Usage: yarn apply:payments-management [--check]
//
// The Payments page is visible to Admin and Manager only (route permissions); the block's data comes from
// paymentAdmin:report, which also checks the role on the server.
//
// --check reports what would change and writes nothing. Same credentials and target rules as the other apply
// scripts (.env: NOCOBASE_API_TOKEN or INIT_ROOT_EMAIL/INIT_ROOT_PASSWORD; NOCOBASE_API_URL).

const fs = require('fs');
const path = require('path');

const MARKER = 'BW-PAYMENTS management-page';
const TITLE = 'Payments overview';
const PAGE_TITLE = 'Payments';
const readCode = () => fs.readFileSync(path.join(__dirname, 'ui', 'payments-management.js'), 'utf8');
const codeOf = (m) => String(m?.stepParams?.jsSettings?.runJs?.code || '');

function findInTree(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (predicate(node)) return node;
  for (const value of Object.values(node.subModels || {})) {
    for (const child of Array.isArray(value) ? value : [value]) {
      const hit = findInTree(child, predicate);
      if (hit) return hit;
    }
  }
  return null;
}

/** Grid layout with the overview block in its own first row; other rows unchanged. */
function layoutWithBlockFirst(grid, blockUid) {
  const props = grid?.props || grid?.stepParams?.gridSettings?.grid || {};
  const rows = {};
  const sizes = {};
  const order = [];
  for (const key of props.rowOrder || Object.keys(props.rows || {})) {
    const cells = (props.rows || {})[key] || [];
    const kept = cells.map((col) => col.filter((uid) => uid !== blockUid)).filter((col) => col.length);
    if (!kept.length || key === 'overview') continue;
    rows[key] = kept;
    sizes[key] = (props.sizes || {})[key] && (props.sizes || {})[key].length === kept.length ? props.sizes[key] : kept.map(() => Math.floor(24 / kept.length));
    order.push(key);
  }
  return { rows: { overview: [[blockUid]], ...rows }, sizes: { overview: [24], ...sizes }, rowOrder: ['overview', ...order] };
}

async function main() {
  const { createClient, formatErrors } = require('./nocobase-api');
  const check = process.argv.includes('--check');
  const client = await createClient();
  const fail = (what, result) => new Error(`${what} failed (${result.status}):\n${formatErrors(result.json)}`);
  const filter = encodeURIComponent(JSON.stringify({ title: PAGE_TITLE, type: 'flowPage' }));
  const routes = await client.request(`desktopRoutes:list?paginate=false&filter=${filter}`);
  if (!routes.ok) throw fail('desktopRoutes:list', routes);
  const page = (routes.json?.data || [])[0];
  if (!page) throw new Error(`The "${PAGE_TITLE}" page was not found.`);
  const surface = await client.request(`flowSurfaces:get?pageSchemaUid=${page.schemaUid}`);
  if (!surface.ok) throw fail('flowSurfaces:get', surface);
  const tree = surface.json?.data?.tree;
  const grid = findInTree(tree, (n) => n.use === 'BlockGridModel');
  if (!grid) throw new Error('The Payments page has no block grid.');
  const code = readCode();
  let block = findInTree(grid, (n) => n.use === 'JSBlockModel' && codeOf(n).includes(MARKER));
  let status;
  if (block && codeOf(block) === code) status = 'up to date';
  else if (check) status = block ? 'outdated (would refresh)' : 'missing (would add)';
  else if (block) {
    const stepParams = { ...block.stepParams, jsSettings: { ...(block.stepParams?.jsSettings || {}), runJs: { ...(block.stepParams?.jsSettings?.runJs || {}), version: 'v2', code } } };
    const updated = await client.request(`flowModels:update?filterByTk=${block.uid}`, { method: 'POST', body: { stepParams } });
    if (!updated.ok) throw fail(`flowModels:update ${block.uid}`, updated);
    status = 'refreshed';
  } else {
    const added = await client.request('flowSurfaces:addBlock', { method: 'POST', body: { target: { uid: grid.uid }, type: 'jsBlock', settings: { title: TITLE, version: 'v2', code } } });
    if (!added.ok) throw fail('flowSurfaces:addBlock', added);
    block = { uid: added.json?.data?.uid };
    status = 'added';
  }
  if (!check && block?.uid) {
    const fresh = await client.request(`flowSurfaces:get?pageSchemaUid=${page.schemaUid}`);
    const freshGrid = findInTree(fresh.json?.data?.tree, (n) => n.uid === grid.uid);
    const layout = await client.request('flowSurfaces:setLayout', { method: 'POST', body: { target: { uid: grid.uid }, ...layoutWithBlockFirst(freshGrid, block.uid) } });
    if (!layout.ok) throw fail('flowSurfaces:setLayout', layout);
  }
  console.log(JSON.stringify({ status: 'ok', mode: check ? 'check' : 'apply', target: client.baseUrl, page: page.schemaUid, block: block?.uid || null, result: status }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Payments overview apply failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { MARKER, TITLE, findInTree, layoutWithBlockFirst, readCode };
