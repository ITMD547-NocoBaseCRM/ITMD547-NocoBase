// Review reminders – configuration applied to the running NocoBase (idempotent). Environment-neutral like
// rbac-core: `request(action, { method, body })` resolves to { ok, status, json }. Used by
// scripts/apply-review-reminders.js (Node, .env credentials) and from an admin browser session.
//
//   1. Workflow "Customer reviews: send due reminders": schedule trigger every 15 minutes, one node
//      "Send due review reminders" (customerReviewReminders). Created disabled, then enabled.
//   2. "Review reminders" block (scripts/ui/customer-review-reminders.js) on Customers → Customer Reviews, below the
//      review list; refreshed when its code changed.
// Nothing else is changed. The plugin creates its tables, the settings row and the in-app channel on start.

const WORKFLOW_TITLE = 'Customer reviews: send due reminders';
const NODE_TYPE = 'customerReviewReminders';
const NODE_TITLE = 'Send due review reminders';
const BLOCK_MARKER = 'BW-REVIEWS reminders-panel';
const CUSTOMERS_PAGE_TITLE = 'Customers';
const REVIEWS_TAB_TITLE = 'Customer Reviews';
const SCHEDULE = '*/15 * * * *';

function workflowDefinition(startsOn) {
  return {
    title: WORKFLOW_TITLE,
    type: 'schedule',
    sync: false,
    description:
      'Every 15 minutes: sends review reminders that are due (first 48 hours, final 5 days after the invitation email; ' +
      'stops when a review is submitted, the link is used, revoked or expired, or the customer opts out). ' +
      'Created by scripts/apply-review-reminders.js. Schedule and options: Customers → Customer Reviews → Review reminders → Settings.',
    config: { mode: 0, repeat: SCHEDULE, startsOn },
  };
}

async function applyReviewReminders(request, { blockCode, check = false, log = () => {} } = {}) {
  const call = async (action, opts) => {
    const r = await request(action, opts);
    if (!r.ok) throw new Error(`${action.split('?')[0]} failed (${r.status}): ${JSON.stringify(r.json && (r.json.errors || r.json)).slice(0, 300)}`);
    return r.json && r.json.data;
  };
  const q = (v) => encodeURIComponent(JSON.stringify(v));
  const changes = [];
  const note = (m) => { changes.push(m); log(m); };

  // 1. Workflow
  const versions = (await call(`workflows:list?paginate=false&filter=${q({ title: WORKFLOW_TITLE })}&appends=versionStats`)) || [];
  let wf = versions.find((w) => w.enabled) || versions.find((w) => w.current) || versions[0];
  if (!wf) {
    note('workflow: create "Customer reviews: send due reminders" (every 15 minutes)');
    if (!check) wf = await call('workflows:create', { method: 'POST', body: { ...workflowDefinition(new Date().toISOString()), enabled: false } });
  }
  if (wf) {
    const nodes = (await call(`workflows/${wf.id}/nodes:list?paginate=false`)) || [];
    if (!nodes.some((n) => n.type === NODE_TYPE)) {
      if (Number(wf.versionStats && wf.versionStats.executed) > 0) throw new Error('The reminder workflow has run before but has no reminder node; add the node in a new version manually.');
      note('workflow: add node "Send due review reminders"');
      if (!check) await call(`workflows/${wf.id}/nodes:create`, { method: 'POST', body: { type: NODE_TYPE, title: NODE_TITLE, config: {}, upstreamId: null } });
    }
    if (!wf.enabled) {
      note('workflow: enable');
      if (!check) await call(`workflows:update?filterByTk=${wf.id}`, { method: 'POST', body: { enabled: true } });
    }
  }

  // 2. Block on Customers → Customer Reviews
  if (blockCode) {
    const pages = (await call(`desktopRoutes:list?paginate=false&appends[]=children&filter=${q({ title: CUSTOMERS_PAGE_TITLE, type: 'flowPage' })}`)) || [];
    const page = pages.find((p) => (p.children || []).some((c) => c.title === REVIEWS_TAB_TITLE));
    if (!page) throw new Error('Customers → Customer Reviews tab not found (run yarn apply:customer-reviews first).');
    const tab = page.children.find((c) => c.title === REVIEWS_TAB_TITLE);
    const find = (node, pred) => {
      if (!node || typeof node !== 'object') return null;
      if (pred(node)) return node;
      for (const v of Object.values(node.subModels || {})) for (const c of Array.isArray(v) ? v : [v]) { const hit = find(c, pred); if (hit) return hit; }
      return null;
    };
    const tree = (await call(`flowSurfaces:get?pageSchemaUid=${page.schemaUid}`)).tree;
    const tabModel = find(tree, (n) => n.uid === tab.schemaUid);
    const grid = find(tabModel, (n) => n.use === 'BlockGridModel');
    if (!grid) throw new Error('The Customer Reviews tab has no block grid.');
    const codeOf = (m) => String((m && m.stepParams && m.stepParams.jsSettings && m.stepParams.jsSettings.runJs && m.stepParams.jsSettings.runJs.code) || '');
    let block = find(tabModel, (n) => n.use === 'JSBlockModel' && codeOf(n).includes(BLOCK_MARKER));
    const setCode = async (uid, code) => {
      const model = await call(`flowModels:findOne?uid=${uid}`);
      const stepParams = { ...model.stepParams, jsSettings: { ...((model.stepParams || {}).jsSettings || {}), runJs: { ...(((model.stepParams || {}).jsSettings || {}).runJs || {}), version: 'v2', code } } };
      await call(`flowModels:update?filterByTk=${uid}`, { method: 'POST', body: { stepParams } });
    };
    if (!block) {
      note('Customer Reviews tab: add "Review reminders" block');
      if (!check) {
        // flowSurfaces validates block code and can't tell custom resources from collections: add a placeholder,
        // then set the real code on the model.
        const added = await call('flowSurfaces:addBlock', { method: 'POST', body: { target: { uid: grid.uid }, type: 'jsBlock', settings: { title: 'Review reminders', version: 'v2', code: `// ${BLOCK_MARKER} placeholder\nctx.render(null);` } } });
        await setCode(added.uid, blockCode);
      }
    } else if (codeOf(block) !== blockCode) {
      note('Customer Reviews tab: refresh "Review reminders" block');
      if (!check) await setCode(block.uid, blockCode);
    }
  }
  return changes;
}

module.exports = { applyReviewReminders, workflowDefinition, WORKFLOW_TITLE, NODE_TYPE, BLOCK_MARKER };
