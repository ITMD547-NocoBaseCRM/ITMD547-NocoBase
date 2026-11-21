// Static tests of the services catalog and the import planner. Run: yarn test:services-catalog
const test = require('node:test');
const assert = require('node:assert/strict');
const catalog = require('./catalog');
const { planImport, norm } = require('./plan');

test('catalog: 92 source listings = 86 distinct services + 6 repeated listings, unique keys and names', () => {
  assert.equal(catalog.SERVICES.length, 86);
  assert.equal(catalog.REPEATED_LISTINGS.length, 6);
  assert.equal(new Set(catalog.SERVICES.map((s) => s.key)).size, 86);
  assert.equal(new Set(catalog.SERVICES.map((s) => norm(s.name))).size, 86);
  for (const r of catalog.REPEATED_LISTINGS) assert.ok(catalog.SERVICES.find((s) => s.key === r.key), r.key);
});

test('catalog: prices, durations and types follow the source rules', () => {
  const by = Object.fromEntries(catalog.SERVICES.map((s) => [s.key, s]));
  assert.equal(by['wax-full-body'].durationMinutes, 180);
  assert.equal(by['wax-full-body'].price, '280.00');
  assert.equal(by['massage-sculpting'].price, null); // not specified, not $0
  assert.equal(by['membership-brazilian-take-it-all-off'].price, null); // membership-based
  for (const k of ['package-brightening-4', 'package-body-sculpting-cavitation', 'package-bf-3-lash-lifts', 'package-bf-6-brazilian']) {
    assert.equal(by[k].serviceType, 'package');
    assert.equal(by[k].price, null, `${k}: package total is not a session price`);
    assert.ok(by[k].packagePrice);
  }
  assert.deepEqual(by['facial-signature-sundays'].availableDays, ['sun']);
  for (const s of catalog.SERVICES) {
    assert.ok(Number.isInteger(s.durationMinutes) && s.durationMinutes > 0, s.key);
    if (s.price !== null) assert.match(s.price, /^\d+\.\d{2}$/, s.key);
    assert.ok(catalog.CATEGORIES.find((c) => c.key === s.category), s.key);
  }
  // Descriptions only where the source gave one.
  assert.equal(catalog.SERVICES.filter((s) => s.description).length, 19);
});

const C = { CATEGORIES: catalog.CATEGORIES, SERVICES: catalog.SERVICES };

test('plan: empty CRM → everything created, categories created', () => {
  const p = planImport({ services: [], categories: [], catalog: C });
  assert.equal(p.create.length, 86);
  assert.equal(p.categories.filter((c) => c.action === 'create').length, 10);
});

test('plan: exact name match updates, keeps existing description, never merges similar names', () => {
  const services = [
    { id: 1, name: 'Swedish Massage', description: 'Our classic', price: 90, durationMinutes: 50, serviceCategoryId: 7 },
    { id: 2, name: 'Haircut & Style', description: 'Wash, cut, and blow-dry', price: 65, durationMinutes: 45 },
    { id: 3, name: 'eyebrow tint', price: 25, durationMinutes: 30 },
  ];
  const p = planImport({ services, categories: [{ id: 7, name: 'Massage & Body Care' }], catalog: C, usage: { 2: { appointmentLines: 3 } } });
  const sw = p.update.find((u) => u.serviceId === '1');
  assert.equal(sw.changes.price, '120.00');
  assert.equal(sw.changes.durationMinutes, 60);
  assert.equal(sw.changes.description, undefined); // existing description kept
  assert.ok(p.update.find((u) => u.serviceId === '3' && u.catalogKey === 'brow-tint')); // case-insensitive exact name
  assert.ok(!p.update.find((u) => u.catalogKey === 'brow-tint-wax'));
  assert.equal(p.deactivate.length, 1); // Haircut is referenced → kept inactive
  assert.equal(p.deactivate[0].serviceId, '2');
  assert.equal(p.create.length, 84);
});

test('plan: unreferenced unknown services are removed; referenced ones are only deactivated', () => {
  const p = planImport({
    services: [{ id: 10, name: 'Test Service A', price: 1, durationMinutes: 10 }, { id: 11, name: 'Test Service B', price: 1, durationMinutes: 10 }],
    categories: [],
    catalog: C,
    usage: { 11: { membershipBenefits: 1 }, 10: { staff: 2 } },
  });
  assert.deepEqual(p.remove.map((r) => r.serviceId), ['10']);
  assert.deepEqual(p.deactivate.map((r) => r.serviceId), ['11']);
});

test('plan: re-running after import changes nothing (idempotent via sourceKey)', () => {
  const first = planImport({ services: [], categories: [], catalog: C });
  const cats = first.categories.map((c, i) => ({ id: 100 + i, name: c.name }));
  const catId = Object.fromEntries(first.categories.map((c, i) => [c.key, 100 + i]));
  const imported = first.create.map((c, i) => ({ id: 1000 + i, ...c, serviceCategoryId: catId[c.categoryKey] }));
  const second = planImport({ services: imported, categories: cats, catalog: C });
  assert.equal(second.create.length, 0);
  assert.equal(second.update.length, 0, JSON.stringify(second.update[0]));
  assert.equal(second.unchanged.length, 86);
  assert.equal(second.remove.length + second.deactivate.length, 0);
});

test('plan: a renamed record keeps matching by sourceKey; duplicate names are flagged, not guessed', () => {
  const renamed = planImport({ services: [{ id: 5, name: 'Swedish Massage (60)', sourceKey: 'massage-swedish', price: 120, durationMinutes: 60 }], categories: [], catalog: C });
  assert.equal(renamed.update.find((u) => u.serviceId === '5').changes.name, 'Swedish Massage');
  const dup = planImport({ services: [{ id: 6, name: 'Nose wax' }, { id: 7, name: 'NOSE WAX' }], categories: [], catalog: C });
  assert.ok(dup.review.find((r) => r.type === 'ambiguous-name' && r.catalogKey === 'wax-nose'));
  assert.ok(!dup.create.find((c) => c.catalogKey === 'wax-nose')); // never a third copy
  assert.ok(dup.blocked.find((b) => b.catalogKey === 'wax-nose'));
  assert.equal(dup.remove.length + dup.deactivate.length, 0); // the candidates are not cleaned up either
  const mapped = planImport({ services: [{ id: 6, name: 'Nose wax' }, { id: 7, name: 'NOSE WAX' }], categories: [], catalog: C, mapping: { 'wax-nose': 7 } });
  assert.ok(mapped.update.find((u) => u.serviceId === '7' && u.matchedBy === 'mapping'));
});
