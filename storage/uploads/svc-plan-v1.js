// Services catalog import – planning (pure, no I/O). Given the current CRM state and the catalog, decides what an
// import would do. Used for the dry run and by the apply step, so both always agree.
//
// Matching, in order (never fuzzy):
//   1. services.sourceKey === catalog key (records already imported once → idempotent re-runs);
//   2. an explicit mapping supplied by an administrator ({ [catalogKey]: serviceId });
//   3. the same name after normalization (case, spaces, punctuation and emoji ignored), when exactly one existing
//      record has it.
// Similar but different names are never merged: they are listed as "review" items instead.
//
// Existing services that match no catalog entry are cleanup candidates:
//   - no references at all → delete (after a backup);
//   - referenced by appointments, payments-bearing records, memberships or staff assignments → kept, set inactive,
//     and listed for review (nothing that references them is deleted or changed).

const norm = (v) =>
  String(v || '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const words = (v) => new Set(norm(v).split(' ').filter((w) => w.length > 2 && !['and', 'the', 'with', 'wax', 'only'].includes(w)));
function similarity(a, b) {
  const A = words(a);
  const B = words(b);
  if (!A.size || !B.size) return 0;
  let common = 0;
  for (const w of A) if (B.has(w)) common += 1;
  return common / Math.min(A.size, B.size);
}

const money = (v) => (v === null || v === undefined || v === '' ? null : Number(v).toFixed(2));
const sameMoney = (a, b) => money(a) === money(b);
const sameList = (a, b) => JSON.stringify([...(a || [])].sort()) === JSON.stringify([...(b || [])].sort());

/**
 * @param {object} input
 * @param {Array} input.services       existing services: { id, name, description, price, durationMinutes, active, serviceCategoryId, sourceKey?, ... }
 * @param {Array} input.categories     existing serviceCategories: { id, name }
 * @param {object} input.usage         { [serviceId]: { appointmentLines, appointments, staff, membershipBenefits } }
 * @param {object} input.catalog       { CATEGORIES, SERVICES }
 * @param {object} [input.mapping]     explicit { catalogKey: serviceId }
 */
function planImport({ services, categories, usage = {}, catalog, mapping = {} }) {
  const plan = { categories: [], create: [], update: [], unchanged: [], blocked: [], remove: [], deactivate: [], review: [], warnings: [] };

  // Categories by name (existing ones reused).
  const catByName = new Map(categories.map((c) => [norm(c.name), c]));
  const categoryRef = {};
  for (const c of catalog.CATEGORIES) {
    const found = catByName.get(norm(c.name));
    categoryRef[c.key] = found ? { id: String(found.id), name: found.name } : { id: null, name: c.name };
    plan.categories.push({ key: c.key, name: c.name, action: found ? 'reuse' : 'create', id: found ? String(found.id) : null });
  }

  const byId = new Map(services.map((s) => [String(s.id), s]));
  const byKey = new Map(services.filter((s) => s.sourceKey).map((s) => [s.sourceKey, s]));
  const byName = new Map();
  for (const s of services) {
    const k = norm(s.name);
    byName.set(k, [...(byName.get(k) || []), s]);
  }
  const claimed = new Map(); // serviceId -> catalog key

  for (const entry of catalog.SERVICES) {
    let match = byKey.get(entry.key) || null;
    let how = match ? 'sourceKey' : null;
    if (!match && mapping[entry.key] && byId.get(String(mapping[entry.key]))) {
      match = byId.get(String(mapping[entry.key]));
      how = 'mapping';
    }
    if (!match) {
      const same = (byName.get(norm(entry.name)) || []).filter((s) => !s.sourceKey || s.sourceKey === entry.key);
      if (same.length === 1) {
        match = same[0];
        how = 'name';
      } else if (same.length > 1) {
        plan.review.push({ type: 'ambiguous-name', catalogKey: entry.key, name: entry.name, candidates: same.map((s) => ({ id: String(s.id), name: s.name })) });
        // Not imported until an administrator maps it to one record (otherwise a third copy would be created).
        plan.blocked.push({ catalogKey: entry.key, name: entry.name, reason: 'several existing services have this name; supply a mapping' });
        for (const c of same) claimed.set(String(c.id), `blocked:${entry.key}`);
        continue;
      }
    }
    if (match && claimed.has(String(match.id))) {
      plan.review.push({ type: 'double-match', catalogKey: entry.key, name: entry.name, serviceId: String(match.id), alreadyUsedBy: claimed.get(String(match.id)) });
      match = null;
    }
    const target = {
      sourceKey: entry.key,
      name: entry.name,
      // Existing descriptions are preserved; the catalog description fills only an empty one.
      description: undefined,
      durationMinutes: entry.durationMinutes,
      price: money(entry.price),
      serviceCategoryId: categoryRef[entry.category].id,
      categoryKey: entry.category,
      alsoListedIn: entry.alsoListedIn,
      serviceType: entry.serviceType,
      availableDays: entry.availableDays,
      packagePrice: money(entry.packagePrice),
      packageSessions: entry.packageSessions,
      active: true,
    };
    if (!match) {
      plan.create.push({ ...target, description: entry.description, catalogKey: entry.key });
      // Similar existing names: listed for review, never merged.
      for (const s of services) {
        if (s.sourceKey) continue;
        const score = similarity(s.name, entry.name);
        if (score >= 0.5 && norm(s.name) !== norm(entry.name)) plan.review.push({ type: 'similar-name', catalogKey: entry.key, name: entry.name, existing: { id: String(s.id), name: s.name }, score: Math.round(score * 100) / 100 });
      }
      continue;
    }
    claimed.set(String(match.id), entry.key);
    const changes = {};
    if (match.sourceKey !== entry.key) changes.sourceKey = entry.key;
    if (match.name !== entry.name) changes.name = entry.name;
    if (!match.description && entry.description) changes.description = entry.description;
    if (Number(match.durationMinutes) !== entry.durationMinutes) changes.durationMinutes = entry.durationMinutes;
    if (!sameMoney(match.price, target.price)) changes.price = target.price;
    if (String(match.serviceCategoryId || '') !== String(target.serviceCategoryId || '') || !target.serviceCategoryId) changes.serviceCategory = categoryRef[entry.category].name;
    if ((match.serviceType || 'service') !== entry.serviceType || match.serviceType == null) changes.serviceType = entry.serviceType;
    if (!sameList(match.availableDays, entry.availableDays)) changes.availableDays = entry.availableDays;
    if (!sameMoney(match.packagePrice, target.packagePrice)) changes.packagePrice = target.packagePrice;
    if ((match.packageSessions ?? null) !== (entry.packageSessions ?? null)) changes.packageSessions = entry.packageSessions;
    if (match.active === false) changes.active = true;
    const row = { serviceId: String(match.id), catalogKey: entry.key, matchedBy: how, current: { name: match.name, price: money(match.price), durationMinutes: match.durationMinutes }, changes };
    if (Object.keys(changes).length) plan.update.push(row);
    else plan.unchanged.push(row);
    if (changes.price !== undefined && (usage[String(match.id)] || {}).appointmentLines) {
      plan.warnings.push(`${entry.name}: price changes from ${money(match.price) ?? 'none'} to ${target.price ?? 'none'}. Existing appointments keep their booked price (priceAtBooking); only new bookings use the new price.`);
    }
  }

  for (const s of services) {
    if (claimed.has(String(s.id))) continue;
    const u = usage[String(s.id)] || {};
    const refs = (u.appointmentLines || 0) + (u.appointments || 0) + (u.membershipBenefits || 0);
    const item = { serviceId: String(s.id), name: s.name, price: money(s.price), durationMinutes: s.durationMinutes, usage: { appointmentLines: u.appointmentLines || 0, appointments: u.appointments || 0, staff: u.staff || 0, membershipBenefits: u.membershipBenefits || 0 } };
    if (refs === 0) plan.remove.push({ ...item, alsoRemoves: u.staff ? `${u.staff} staff assignment(s) of this service` : null });
    else plan.deactivate.push({ ...item, reason: 'Referenced by appointments or memberships: kept for history, set inactive so it can no longer be booked. Review whether those records are test data.' });
  }

  for (const entry of catalog.SERVICES) {
    if (entry.price === null && entry.serviceType === 'service') plan.warnings.push(`${entry.name}: no price in the catalog; stored empty (not $0). Set it before taking bookings.`);
  }
  return plan;
}

module.exports = { planImport, norm, similarity, money };
