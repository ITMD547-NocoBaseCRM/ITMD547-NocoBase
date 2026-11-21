// Services catalog import – rollback (idempotent). Environment-neutral like rbac-core.
//
// Uses the backup written before the import (services-backup-before-catalog-*.json: services, categories,
// membershipBenefits, ...):
//   1. services that existed before: name, description, price, durationMinutes, active and category restored;
//   2. services created by the import (sourceKey set, not in the backup): deleted when nothing references them,
//      otherwise deactivated (bookings made after the import keep their service);
//   3. membership benefits created by the import: deleted; categories created by the import: deleted when empty,
//      otherwise deactivated; categories from the backup: active flag restored.
// The added columns (sourceKey, serviceType, availableDays, availableFrom, availableUntil, packagePrice,
// packageSessions, listedInCategories) are left in place: dropping columns is destructive and they are unused
// after a rollback. Remove them in Settings → Data sources → services if needed.

async function rollbackCatalog(request, { backup, check = false, log = () => {} }) {
  const call = async (action, opts) => {
    const r = await request(action, opts);
    if (!r.ok) throw new Error(`${action.split('?')[0]} failed (${r.status}): ${JSON.stringify(r.json && (r.json.errors || r.json)).slice(0, 300)}`);
    return r.json && r.json.data;
  };
  const changes = [];
  const note = (m) => { changes.push(m); log(m); };
  const q = (v) => encodeURIComponent(JSON.stringify(v));
  const beforeIds = new Set(backup.services.map((s) => String(s.id)));
  const services = (await call('services:list?paginate=false')) || [];

  for (const old of backup.services) {
    const cur = services.find((s) => String(s.id) === String(old.id));
    if (!cur) { note(`service ${old.id} "${old.name}" no longer exists (not recreated)`); continue; }
    const values = { name: old.name, description: old.description ?? null, price: old.price ?? null, durationMinutes: old.durationMinutes, active: old.active, serviceCategoryId: old.serviceCategoryId ?? null };
    const differs = Object.keys(values).some((k) => String(cur[k] ?? '') !== String(values[k] ?? ''));
    if (!differs) continue;
    note(`restore "${old.name}"`);
    if (!check) await call(`services:update?filterByTk=${old.id}`, { method: 'POST', body: values });
  }

  const created = services.filter((s) => s.sourceKey && !beforeIds.has(String(s.id)));
  const lines = (await call(`appointmentServices:list?paginate=false&fields[]=serviceId&filter=${q({ serviceId: { $in: created.map((s) => String(s.id)) } })}`)) || [];
  const used = new Set(lines.map((l) => String(l.serviceId)));
  const benefitIdsBefore = new Set((backup.membershipBenefits || []).map((b) => String(b.id)));
  const benefits = ((await call('membershipBenefits:list?paginate=false')) || []).filter((b) => !benefitIdsBefore.has(String(b.id)) && created.some((s) => String(s.id) === String(b.serviceId)));
  for (const b of benefits) {
    note(`delete membership benefit ${b.id}`);
    if (!check) await call(`membershipBenefits:destroy?filterByTk=${b.id}`, { method: 'POST' });
  }
  for (const s of created) {
    if (used.has(String(s.id))) {
      if (s.active === false) continue;
      note(`deactivate "${s.name}" (booked after the import)`);
      if (!check) await call(`services:update?filterByTk=${s.id}`, { method: 'POST', body: { active: false } });
    } else {
      note(`delete "${s.name}"`);
      if (!check) {
        const links = (await call(`staffServices:list?paginate=false&filter=${q({ serviceId: String(s.id) })}`)) || [];
        for (const l of links) await call(`staffServices:destroy?filterByTk=${l.id}`, { method: 'POST' });
        await call(`services:update?filterByTk=${s.id}`, { method: 'POST', body: { listedInCategories: [] } }).catch(() => undefined);
        await call(`services:destroy?filterByTk=${s.id}`, { method: 'POST' });
      }
    }
  }

  const catIdsBefore = new Set(backup.categories.map((c) => String(c.id)));
  const categories = (await call('serviceCategories:list?paginate=false')) || [];
  const remaining = check ? services : (await call('services:list?paginate=false&fields[]=id&fields[]=serviceCategoryId')) || [];
  for (const c of categories) {
    const old = backup.categories.find((b) => String(b.id) === String(c.id));
    if (old) {
      if (old.active !== c.active) {
        note(`category "${c.name}": active → ${old.active}`);
        if (!check) await call(`serviceCategories:update?filterByTk=${c.id}`, { method: 'POST', body: { active: old.active } });
      }
      continue;
    }
    if (catIdsBefore.has(String(c.id))) continue;
    const inUse = remaining.some((s) => String(s.serviceCategoryId) === String(c.id));
    note(`${inUse ? 'deactivate' : 'delete'} category "${c.name}"`);
    if (!check) await call(inUse ? `serviceCategories:update?filterByTk=${c.id}` : `serviceCategories:destroy?filterByTk=${c.id}`, { method: 'POST', body: inUse ? { active: false } : undefined });
  }
  return changes;
}

module.exports = { rollbackCatalog };
