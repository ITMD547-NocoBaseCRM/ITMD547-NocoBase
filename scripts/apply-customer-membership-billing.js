// Adds the "Membership billing" panel (scripts/ui/customer-membership-billing.js) to every customer details drawer,
// or refreshes its code. Idempotent.
//
// Usage: yarn apply:membership-billing [--check]
//
// The panel is a JS block next to the customer Details block. It only calls membershipBilling:* (@parlour/plugin-crm),
// which checks the role on the server: Receptionist, Manager and Admin see it; for Staff the server refuses the
// summary and the panel renders nothing.
//
// --check reports what would change and writes nothing. Same credentials and target rules as the other apply
// scripts (.env: NOCOBASE_API_TOKEN or INIT_ROOT_EMAIL/INIT_ROOT_PASSWORD; NOCOBASE_API_URL).

const fs = require('fs');
const path = require('path');

const PANEL_MARKER = 'BW-MEMBERSHIP billing-panel';
const PANEL_TITLE = 'Membership billing';
const readCode = () => fs.readFileSync(path.join(__dirname, 'ui', 'customer-membership-billing.js'), 'utf8');
const codeOf = (m) => String(m?.stepParams?.jsSettings?.runJs?.code || '');

/** The grids that hold an appointment Details block (one per drawer), each with its existing panel if any. */
function panelGrids(all) {
  const byUid = new Map(all.map((m) => [m.uid, m]));
  const details = all.filter((m) => m.use === 'DetailsBlockModel' && m.stepParams?.resourceSettings?.init?.collectionName === 'customers');
  // Only grids that sit in a page or popup (detached copies with no parent are left alone).
  const grids = Array.from(new Set(details.map((d) => d.parentId))).map((uid) => byUid.get(uid)).filter((g) => g && g.use === 'BlockGridModel' && g.parentId);
  return grids.map((grid) => ({ grid, existing: all.find((m) => m.parentId === grid.uid && m.use === 'JSBlockModel' && codeOf(m).includes(PANEL_MARKER)) || null }));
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
  const code = readCode();
  const targets = panelGrids(all);
  if (!targets.length) throw new Error('No customer Details drawer found');
  const results = [];
  for (const { grid, existing } of targets) {
    if (existing && codeOf(existing) === code) results.push({ grid: grid.uid, status: 'up to date', block: existing.uid });
    else if (check) results.push({ grid: grid.uid, status: existing ? 'outdated (would refresh)' : 'missing (would add)' });
    else if (existing) {
      const stepParams = { ...existing.stepParams, jsSettings: { ...(existing.stepParams?.jsSettings || {}), runJs: { ...(existing.stepParams?.jsSettings?.runJs || {}), version: 'v2', code } } };
      const updated = await client.request(`flowModels:update?filterByTk=${existing.uid}`, { method: 'POST', body: { stepParams } });
      if (!updated.ok) throw fail(`flowModels:update ${existing.uid}`, updated);
      results.push({ grid: grid.uid, status: 'refreshed', block: existing.uid });
    } else {
      // Blocks must be added through flowSurfaces so the engine lays them out and links them to the grid.
      const added = await client.request('flowSurfaces:addBlock', { method: 'POST', body: { target: { uid: grid.uid }, type: 'jsBlock', settings: { title: PANEL_TITLE, version: 'v2', code } } });
      if (!added.ok) throw fail(`flowSurfaces:addBlock on ${grid.uid}`, added);
      results.push({ grid: grid.uid, status: 'added', block: added.json?.data?.uid });
    }
  }
  console.log(JSON.stringify({ status: 'ok', mode: check ? 'check' : 'apply', target: client.baseUrl, drawers: results }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Membership billing panel apply failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { PANEL_MARKER, PANEL_TITLE, panelGrids, readCode };
