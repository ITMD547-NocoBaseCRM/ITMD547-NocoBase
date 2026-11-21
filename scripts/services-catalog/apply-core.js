// Services catalog import – apply step (idempotent). Environment-neutral like rbac-core.
//
// Order: schema additions → categories → services (create/update by plan) → extra category listings → membership
// link → deactivate obsolete services → verification against the pre-import baseline.
// Never deletes services, appointments, payments, memberships or staff assignments. Existing appointment lines keep
// their booked price and duration (priceAtBooking / durationAtBooking): only new bookings use catalog values.

const { planImport } = require('./plan');
const { collectState } = require('./dry-run-core');

/** Fields added to `services` (existing fields are never changed). */
const NEW_FIELDS = [
  { name: 'sourceKey', type: 'string', interface: 'input', unique: true, uiSchema: { title: 'Catalog key', 'x-component': 'Input', 'x-read-pretty': true } },
  {
    name: 'serviceType',
    type: 'string',
    interface: 'select',
    defaultValue: 'service',
    uiSchema: {
      title: 'Service type',
      'x-component': 'Select',
      enum: [
        { value: 'service', label: 'Service', color: 'default' },
        { value: 'membership', label: 'Membership', color: 'purple' },
        { value: 'package', label: 'Package', color: 'blue' },
        { value: 'promotion', label: 'Promotion', color: 'orange' },
      ],
    },
  },
  {
    name: 'availableDays',
    type: 'array',
    interface: 'multipleSelect',
    uiSchema: {
      title: 'Bookable days',
      description: 'Empty = every day the salon is open.',
      'x-component': 'Select',
      'x-component-props': { mode: 'multiple' },
      enum: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d, i) => ({ value: d, label: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'][i] })),
    },
  },
  { name: 'availableFrom', type: 'dateOnly', interface: 'date', uiSchema: { title: 'Available from', description: 'Optional promotion start date.', 'x-component': 'DatePicker' } },
  { name: 'availableUntil', type: 'dateOnly', interface: 'date', uiSchema: { title: 'Available until', description: 'Optional promotion end date.', 'x-component': 'DatePicker' } },
  { name: 'packagePrice', type: 'decimal', interface: 'number', precision: 10, scale: 2, uiSchema: { title: 'Package price', description: 'Price of the whole package (not charged per session).', 'x-component': 'InputNumber', 'x-component-props': { step: '0.01', stringMode: true } } },
  { name: 'packageSessions', type: 'integer', interface: 'integer', uiSchema: { title: 'Sessions in package', 'x-component': 'InputNumber', 'x-component-props': { step: '1' } } },
  {
    name: 'listedInCategories',
    type: 'belongsToMany',
    interface: 'm2m',
    target: 'serviceCategories',
    through: 'serviceCategoryListings',
    foreignKey: 'serviceId',
    otherKey: 'serviceCategoryId',
    sourceKey: 'id',
    targetKey: 'id',
    uiSchema: { title: 'Also listed in', 'x-component': 'AssociationField', 'x-component-props': { multiple: true, fieldNames: { label: 'name', value: 'id' } } },
  },
];

async function applyCatalog(request, { catalog, mapping = {}, membershipName, deactivateCategories = true, check = false, log = () => {} } = {}) {
  const call = async (action, opts) => {
    const r = await request(action, opts);
    if (!r.ok) throw new Error(`${action.split('?')[0]} failed (${r.status}): ${JSON.stringify(r.json && (r.json.errors || r.json)).slice(0, 300)}`);
    return r.json && r.json.data;
  };
  const changes = [];
  const note = (m) => { changes.push(m); log(m); };

  // 1. Schema
  const collection = await call('collections:get?filterByTk=services&appends=fields');
  const have = new Set((collection.fields || []).map((f) => f.name));
  for (const field of NEW_FIELDS) {
    if (have.has(field.name)) continue;
    note(`schema: add services.${field.name} (${field.interface})`);
    if (!check) await call('collections/services/fields:create', { method: 'POST', body: field });
  }

  // 2.–3. Plan against the current state
  const before = await collectState(request);
  const plan = planImport({ services: before.services, categories: before.categories, usage: before.usage, catalog, mapping });
  if (plan.blocked.length) throw new Error(`blocked: ${plan.blocked.map((b) => b.name).join(', ')} (supply a mapping)`);

  const catIds = {};
  for (const c of plan.categories) {
    if (c.id) { catIds[c.key] = c.id; continue; }
    note(`category: create "${c.name}"`);
    if (!check) catIds[c.key] = String((await call('serviceCategories:create', { method: 'POST', body: { name: c.name, active: true } })).id);
  }
  const values = (t) => ({
    sourceKey: t.sourceKey,
    name: t.name,
    durationMinutes: t.durationMinutes,
    price: t.price === null ? null : Number(t.price),
    serviceCategoryId: catIds[t.categoryKey] || null,
    serviceType: t.serviceType,
    availableDays: t.availableDays || null,
    packagePrice: t.packagePrice,
    packageSessions: t.packageSessions,
    active: true,
  });
  const byKey = Object.fromEntries(catalog.SERVICES.map((s) => [s.key, s]));
  const serviceIds = {};
  for (const t of plan.create) {
    note(`service: create "${t.name}" (${t.durationMinutes} min, ${t.price ? '$' + t.price : t.packagePrice ? 'package $' + t.packagePrice : 'no price'})`);
    if (!check) serviceIds[t.catalogKey] = String((await call('services:create', { method: 'POST', body: { ...values(t), description: t.description || null } })).id);
  }
  for (const u of [...plan.update, ...plan.unchanged]) {
    serviceIds[u.catalogKey] = u.serviceId;
    if (!Object.keys(u.changes).length) continue;
    const entry = byKey[u.catalogKey];
    const t = { ...entry, sourceKey: entry.key, categoryKey: entry.category, price: entry.price, packagePrice: entry.packagePrice };
    const body = values(t);
    if (u.changes.description) body.description = u.changes.description; // only fills an empty description
    note(`service: update "${u.current.name}" → ${JSON.stringify(u.changes)}`);
    if (!check) await call(`services:update?filterByTk=${u.serviceId}`, { method: 'POST', body });
  }

  // 4. Extra category listings (the same record listed in several catalog sections)
  for (const entry of catalog.SERVICES.filter((s) => s.alsoListedIn.length)) {
    const id = serviceIds[entry.key];
    const wanted = entry.alsoListedIn.map((k) => catIds[k]).filter(Boolean);
    if (check || !id) { note(`listing: "${entry.name}" also in ${entry.alsoListedIn.join(', ')}`); continue; }
    const current = ((await call(`services/${id}/listedInCategories:list?paginate=false`)) || []).map((c) => String(c.id));
    if (JSON.stringify([...current].sort()) === JSON.stringify([...wanted].sort())) continue;
    note(`listing: "${entry.name}" also in ${entry.alsoListedIn.join(', ')}`);
    await call(`services/${id}/listedInCategories:set`, { method: 'POST', body: wanted });
  }

  // 5. Membership-based service → membership benefit (covered by the membership; terms left to the admin)
  const memberEntry = catalog.SERVICES.find((s) => s.membershipBased);
  if (memberEntry && membershipName) {
    const membership = ((await call('memberships:list?paginate=false')) || []).find((m) => m.name === membershipName);
    if (!membership) throw new Error(`membership "${membershipName}" not found`);
    const sid = serviceIds[memberEntry.key];
    const existing = sid ? ((await call(`membershipBenefits:list?paginate=false&filter=${encodeURIComponent(JSON.stringify({ membershipId: String(membership.id), serviceId: sid }))}`)) || []) : [];
    if (!existing.length) {
      note(`membership: "${memberEntry.name}" covered by ${membershipName} (100%; included quantity and period to be set by an admin)`);
      if (!check) {
        await call('membershipBenefits:create', {
          method: 'POST',
          body: { membershipId: membership.id, serviceId: sid, discountPercent: 100, notes: 'Membership-based service (catalog import). Set the included quantity and usage period.' },
        });
      }
    }
  }

  // 6. Obsolete services: deactivate (history kept); empty old categories: deactivate
  for (const d of [...plan.deactivate, ...plan.remove]) {
    const svc = before.services.find((s) => String(s.id) === d.serviceId);
    if (svc && svc.active === false) continue;
    note(`service: deactivate "${d.name}" (kept: ${d.usage.appointmentLines} booked lines, ${d.usage.staff} staff links, ${d.usage.membershipBenefits} membership benefits)`);
    if (!check) await call(`services:update?filterByTk=${d.serviceId}`, { method: 'POST', body: { active: false } });
  }
  if (deactivateCategories && !check) {
    const after = await collectState(request);
    for (const c of after.categories) {
      if (c.active === false || Object.values(catIds).includes(String(c.id))) continue;
      const activeInIt = after.services.filter((s) => String(s.serviceCategoryId) === String(c.id) && s.active !== false);
      if (!activeInIt.length) {
        note(`category: deactivate "${c.name}" (no active services left)`);
        await call(`serviceCategories:update?filterByTk=${c.id}`, { method: 'POST', body: { active: false } });
      }
    }
  }

  // 7. Verification
  let verification = null;
  if (!check) {
    const after = await collectState(request);
    const b = before.baseline;
    const a = after.baseline;
    const again = planImport({ services: after.services, categories: after.categories, usage: after.usage, catalog, mapping });
    verification = {
      historyUnchanged: b.bookedCents === a.bookedCents && b.bookedMinutes === a.bookedMinutes && b.appointmentLines === a.appointmentLines,
      paymentsUnchanged: b.paidCents === a.paidCents && b.refundCents === a.refundCents && b.payments === a.payments,
      appointmentsUnchanged: b.appointments === a.appointments && b.appointmentDurationsFingerprint === a.appointmentDurationsFingerprint,
      rerunWouldChange: again.create.length + again.update.length,
      activeCatalogServices: after.services.filter((s) => s.sourceKey && s.active !== false).length,
      before: b,
      after: a,
    };
    log(`verify: ${JSON.stringify({ ...verification, before: undefined, after: undefined })}`);
  }
  return { changes, plan, verification };
}

module.exports = { applyCatalog, NEW_FIELDS };
