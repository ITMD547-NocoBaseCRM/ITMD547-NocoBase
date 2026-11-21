// Applies automated review reminders to the running NocoBase: the scheduled workflow and the "Review reminders"
// block on Customers → Customer Reviews (scripts/review-reminders/apply-core.js).
//
// Usage: yarn apply:review-reminders [--check]
//
// Prerequisite: @salon/plugin-customer-reviews with the reminder code is running (it creates the reminder tables,
// the settings row and the in-app notification channel on start). Same credentials and target rules as the other
// apply scripts (.env: NOCOBASE_API_TOKEN or INIT_ROOT_EMAIL/INIT_ROOT_PASSWORD; NOCOBASE_API_URL).

const fs = require('fs');
const path = require('path');
const { createClient } = require('./nocobase-api');
const { applyReviewReminders } = require('./review-reminders/apply-core');

async function main() {
  const check = process.argv.includes('--check');
  const client = await createClient();
  const blockCode = fs.readFileSync(path.join(__dirname, 'ui', 'customer-review-reminders.js'), 'utf8');
  const changes = await applyReviewReminders((action, opts) => client.request(action, opts), { blockCode, check, log: (m) => console.log(`${check ? 'would ' : ''}${m}`) });
  console.log(JSON.stringify({ status: 'ok', mode: check ? 'check' : 'apply', target: client.baseUrl, changes: changes.length }, null, 2));
}

main().catch((error) => {
  console.error(`Review reminders apply failed: ${error.message}`);
  process.exitCode = 1;
});
