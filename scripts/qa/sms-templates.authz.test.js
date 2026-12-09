// Authorization tests for saved SMS templates (US-42 T6): the API, not the UI, decides who may use them.
//
// Temporary users each hold exactly one role and every request names that role the way the app does. Admin, Manager and
// Reception (TEMPLATE_ROLES) may list, create, update and delete templates; Staff Tech (r_staff) and member may do
// none of it, and a denied write must leave the template untouched. Needs a running local NocoBase app that has had
// `node scripts/apply-sms-template-permissions.js` applied. Run with: node --test --test-concurrency=1 --test-timeout=180000 scripts/qa/sms-templates.authz.test.js

const assert = require('node:assert/strict');
const { after } = require('node:test');
const { isRejected, qaTest } = require('./support/harness');
const { id, rows } = require('./support/fixtures');
const { TEMPLATES_COLLECTION, TEMPLATE_ROLES } = require('../customer-messaging');

const PREFIX = 'QA T6 ';
const DENIED_ROLES = ['r_staff', 'member'];
const users = new Map();
async function userFor({ world }, role) {
  if (!users.has(role)) users.set(role, world.createRoleUser(role, { linkStaff: false }));
  return users.get(role);
}
const named = (root, name) => root.request(`${TEMPLATES_COLLECTION}:list?paginate=false&filter[name]=${encodeURIComponent(name)}`);
const seed = async (root, name, body = 'original') =>
  id(await root.request(`${TEMPLATES_COLLECTION}:create`, { method: 'POST', body: { name: PREFIX + name, body } }));

after(async () => {
  const { context } = require('./support/harness');
  const ctx = await context();
  if (!ctx.root) return;
  for (const t of rows(await ctx.root.request(`${TEMPLATES_COLLECTION}:list?paginate=false&filter[name][$includes]=${encodeURIComponent(PREFIX)}`)))
    await ctx.root.request(`${TEMPLATES_COLLECTION}:destroy?filterByTk=${t.id}`, { method: 'POST' });
});

for (const role of TEMPLATE_ROLES) {
  qaTest(`${role} can list, create, update and delete templates`, async (ctx) => {
    const user = await userFor(ctx, role);
    assert.ok(!isRejected(await user.request(`${TEMPLATES_COLLECTION}:list?paginate=false`)), 'list');
    const created = await user.request(`${TEMPLATES_COLLECTION}:create`, { method: 'POST', body: { name: `${PREFIX}${role} new`, body: 'hello {{firstName}}' } });
    assert.ok(!isRejected(created), `create (${created.status})`);
    const templateId = id(created);
    const updated = await user.request(`${TEMPLATES_COLLECTION}:update?filterByTk=${templateId}`, { method: 'POST', body: { name: `${PREFIX}${role} renamed`, body: 'changed' } });
    assert.ok(!isRejected(updated), `update (${updated.status})`);
    const read = await user.request(`${TEMPLATES_COLLECTION}:get?filterByTk=${templateId}`);
    assert.equal(read.json?.data?.body, 'changed');
    const removed = await user.request(`${TEMPLATES_COLLECTION}:destroy?filterByTk=${templateId}`, { method: 'POST' });
    assert.ok(!isRejected(removed), `destroy (${removed.status})`);
    assert.equal(rows(await named(ctx.root, `${PREFIX}${role} renamed`)).length, 0);
  });
}

for (const role of DENIED_ROLES) {
  qaTest(`${role} has no access to templates, and denied writes change nothing`, async (ctx) => {
    const user = await userFor(ctx, role);
    const templateId = await seed(ctx.root, `${role} protected`);
    assert.ok(isRejected(await user.request(`${TEMPLATES_COLLECTION}:list?paginate=false`)), 'list');
    assert.ok(isRejected(await user.request(`${TEMPLATES_COLLECTION}:get?filterByTk=${templateId}`)), 'get');
    assert.ok(isRejected(await user.request(`${TEMPLATES_COLLECTION}:create`, { method: 'POST', body: { name: `${PREFIX}${role} sneaky`, body: 'x' } })), 'create');
    assert.ok(isRejected(await user.request(`${TEMPLATES_COLLECTION}:update?filterByTk=${templateId}`, { method: 'POST', body: { body: 'tampered' } })), 'update');
    assert.ok(isRejected(await user.request(`${TEMPLATES_COLLECTION}:destroy?filterByTk=${templateId}`, { method: 'POST' })), 'destroy');
    const after = await ctx.root.request(`${TEMPLATES_COLLECTION}:get?filterByTk=${templateId}`);
    assert.equal(after.json?.data?.body, 'original', 'the template must be unchanged and still exist');
    assert.equal(rows(await named(ctx.root, `${PREFIX}${role} sneaky`)).length, 0, 'nothing may be created');
  });
}

qaTest('a request without a sign-in cannot read or write templates', async ({ root }) => {
  const { createClient } = require('../nocobase-api');
  const anonymous = await createClient({ token: 'not-a-real-token' });
  assert.ok(isRejected(await anonymous.request(`${TEMPLATES_COLLECTION}:list?paginate=false`)));
  assert.ok(isRejected(await anonymous.request(`${TEMPLATES_COLLECTION}:create`, { method: 'POST', body: { name: `${PREFIX}anon`, body: 'x' } })));
  assert.equal(rows(await named(root, `${PREFIX}anon`)).length, 0);
});
