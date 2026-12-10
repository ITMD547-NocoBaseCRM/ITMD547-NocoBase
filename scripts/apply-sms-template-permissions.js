// Applies the access rules for saved SMS templates (US-42 T6) to the running NocoBase instance.
//
// Usage: node scripts/apply-sms-template-permissions.js [--check]
//
// Idempotent. For the `smsTemplates` collection it gives every role in TEMPLATE_ROLES (scripts/customer-messaging.js:
// Admin, Manager, Reception) an explicit rule allowing view, create, update and delete, and gives every other role
// except root an explicit rule allowing nothing. Without the explicit rule a role falls back to its global strategy,
// which for Staff Tech (r_staff) allows writing every collection and for member allows reading every collection.
// Roles created later fall back to their strategy again, so re-run this after adding a role. --check writes nothing.

const { TEMPLATES_COLLECTION, TEMPLATE_ROLES, templateRoleActions } = require('./customer-messaging');
const { createClient, formatErrors } = require('./nocobase-api');

const DATA_SOURCE = 'main';
const fail = (what, result) => new Error(`${what} failed (${result.status}):\n${formatErrors(result.json)}`);
const locator = `filter[dataSourceKey]=${DATA_SOURCE}&filter[name]=${TEMPLATES_COLLECTION}`;

// name -> sorted fields, so two action lists compare regardless of order.
const shape = (actions) => JSON.stringify((actions || []).map((a) => [a.name, [...(a.fields || [])].sort()]).sort());

async function ensureRole(client, check, roleName, wanted) {
  const base = `roles/${roleName}/dataSourceResources`;
  const got = await client.request(`${base}:get?${locator}&appends[]=actions`);
  if (!got.ok) throw fail(`${base}:get`, got);
  const existing = got.json?.data;
  const same = existing && existing.usingActionsConfig === true && shape(existing.actions) === shape(wanted);
  if (same) return 'present';
  if (check) return existing ? 'differs' : 'missing';
  if (existing) {
    const removed = await client.request(`${base}:destroy?${locator}`, { method: 'POST' });
    if (!removed.ok) throw fail(`${base}:destroy`, removed);
  }
  const created = await client.request(`${base}:create`, {
    method: 'POST',
    body: { dataSourceKey: DATA_SOURCE, name: TEMPLATES_COLLECTION, usingActionsConfig: true, actions: wanted },
  });
  if (!created.ok) throw fail(`${base}:create`, created);
  return existing ? 'updated' : 'created';
}

async function main() {
  const check = process.argv.includes('--check');
  const client = await createClient();
  const roles = await client.request('roles:list?paginate=false');
  if (!roles.ok) throw fail('roles:list', roles);
  const names = (roles.json.data || []).map((r) => r.name).filter((n) => n !== 'root');
  const missing = TEMPLATE_ROLES.filter((n) => !names.includes(n));
  if (missing.length) throw new Error(`these roles do not exist: ${missing.join(', ')}`);
  const summary = { status: 'ok', mode: check ? 'check' : 'apply', target: client.baseUrl, allowed: {}, denied: {} };
  for (const name of names) {
    const allowed = TEMPLATE_ROLES.includes(name);
    summary[allowed ? 'allowed' : 'denied'][name] = await ensureRole(client, check, name, allowed ? templateRoleActions() : []);
  }
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error) => {
  console.error(`SMS template permissions apply failed: ${error.message}`);
  process.exitCode = 1;
});
