// BeautyWithin services catalog: dry run, import and rollback against the running NocoBase.
//
// Usage:
//   yarn services:catalog dry-run                 read-only: backup + plan (scripts/backups/services-*.json)
//   yarn services:catalog apply [--check]         import (Admin credentials from .env); --check writes nothing
//   yarn services:catalog rollback <backup.json> [--check]
//
// Decisions recorded with the owner on 2026-11-20 (see docs/services-catalog.md):
//   - existing "Deep Tissue" is the catalog's "Deep Tissue Massage" (mapping below);
//   - "Membership Brazilian take it all off" is covered by the Silver Glow membership;
//   - similar names in the catalog are separate services (as on the booking site); nothing is merged.
// Same credentials and target rules as the other apply scripts (.env: NOCOBASE_API_TOKEN or
// INIT_ROOT_EMAIL/INIT_ROOT_PASSWORD; NOCOBASE_API_URL).

const fs = require('fs');
const path = require('path');
const { createClient } = require('../nocobase-api');
const catalog = require('./catalog');
const { planImport } = require('./plan');
const { collectState, schemaSupport } = require('./dry-run-core');
const { applyCatalog } = require('./apply-core');
const { rollbackCatalog } = require('./rollback-core');

const MAPPING = { 'massage-deep-tissue': '389431454007303' };
const MEMBERSHIP = 'Silver Glow';
const BACKUPS = path.join(__dirname, '..', 'backups');

async function main() {
  const [command, arg] = process.argv.slice(2);
  const check = process.argv.includes('--check');
  const client = await createClient();
  const request = (action, opts) => client.request(action, opts);
  const log = (m) => console.log(`${check ? 'would ' : ''}${m}`);
  if (command === 'dry-run') {
    const state = await collectState(request);
    const plan = planImport({ services: state.services, categories: state.categories, usage: state.usage, catalog, mapping: MAPPING });
    fs.mkdirSync(BACKUPS, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.writeFileSync(path.join(BACKUPS, `services-backup-${stamp}.json`), JSON.stringify(state, null, 1));
    fs.writeFileSync(path.join(BACKUPS, `services-dry-run-${stamp}.json`), JSON.stringify({ support: schemaSupport(state.schemaFields), plan }, null, 1));
    console.log(JSON.stringify({ create: plan.create.length, update: plan.update.length, unchanged: plan.unchanged.length, blocked: plan.blocked.length, deactivate: plan.deactivate.length, remove: plan.remove.length, review: plan.review.length, baseline: state.baseline }, null, 2));
  } else if (command === 'apply') {
    const { verification } = await applyCatalog(request, { catalog, mapping: MAPPING, membershipName: MEMBERSHIP, check, log });
    if (verification && !(verification.historyUnchanged && verification.paymentsUnchanged && verification.appointmentsUnchanged)) {
      throw new Error('verification failed: historical bookings or payments changed; roll back with the backup');
    }
  } else if (command === 'rollback') {
    if (!arg || !fs.existsSync(arg)) throw new Error('give the backup file written by dry-run (or before the import)');
    await rollbackCatalog(request, { backup: JSON.parse(fs.readFileSync(arg, 'utf8')), check, log });
  } else {
    throw new Error('usage: services:catalog dry-run | apply [--check] | rollback <backup.json> [--check]');
  }
}

main().catch((error) => {
  console.error(`Services catalog: ${error.message}`);
  process.exitCode = 1;
});
