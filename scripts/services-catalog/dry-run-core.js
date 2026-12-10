// Services catalog import – read-only step: snapshot (backup) + dry-run plan. Writes nothing to the CRM data.
// Environment-neutral like rbac-core: `request(action, { method, body })` resolves to { ok, status, json }.

async function collectState(request) {
  const call = async (action, opts) => {
    const r = await request(action, opts);
    if (!r.ok) throw new Error(`${action.split('?')[0]} failed (${r.status}): ${JSON.stringify(r.json && (r.json.errors || r.json)).slice(0, 300)}`);
    return r.json && r.json.data;
  };
  const all = async (collection, params = '') => (await call(`${collection}:list?paginate=false${params}`)) || [];
  const [services, categories, staffServices, membershipBenefits, appointmentLines] = await Promise.all([
    all('services'),
    all('serviceCategories'),
    all('staffServices'),
    all('membershipBenefits'),
    all('appointmentServices', '&fields[]=id&fields[]=serviceId&fields[]=appointmentId&fields[]=priceAtBooking&fields[]=durationAtBooking'),
  ]);
  const appointments = await all('appointments', '&fields[]=id&fields[]=serviceId&fields[]=selectedServiceIds&fields[]=status&fields[]=startTime&fields[]=endTime&fields[]=customerId&fields[]=staffId');
  const payments = await all('payments', '&fields[]=id&fields[]=amount&fields[]=status&fields[]=paymentType&fields[]=appointmentId');
  const schema = await call('collections:get?filterByTk=services&appends=fields');

  const usage = {};
  const bump = (id, key) => {
    if (id === null || id === undefined || id === '') return;
    const u = (usage[String(id)] = usage[String(id)] || { appointmentLines: 0, appointments: 0, staff: 0, membershipBenefits: 0 });
    u[key] += 1;
  };
  appointmentLines.forEach((l) => bump(l.serviceId, 'appointmentLines'));
  appointments.forEach((a) => {
    const ids = new Set([a.serviceId, ...(Array.isArray(a.selectedServiceIds) ? a.selectedServiceIds : [])].filter((x) => x !== null && x !== undefined).map(String));
    ids.forEach((id) => bump(id, 'appointments'));
  });
  staffServices.forEach((s) => bump(s.serviceId, 'staff'));
  membershipBenefits.forEach((b) => bump(b.serviceId, 'membershipBenefits'));

  // Revenue baseline (integer cents, no floating-point totals) to prove the import changes no history.
  const cents = (v) => (v === null || v === undefined || v === '' ? 0 : Math.round(Number(v) * 100));
  const baseline = {
    appointmentLines: appointmentLines.length,
    bookedCents: appointmentLines.reduce((t, l) => t + cents(l.priceAtBooking), 0),
    bookedMinutes: appointmentLines.reduce((t, l) => t + Number(l.durationAtBooking || 0), 0),
    payments: payments.length,
    paidCents: payments.filter((p) => p.status === 'paid' && p.paymentType !== 'refund').reduce((t, p) => t + cents(p.amount), 0),
    refundCents: payments.filter((p) => p.paymentType === 'refund').reduce((t, p) => t + cents(p.amount), 0),
    appointments: appointments.length,
    appointmentDurationsFingerprint: appointments.map((a) => `${a.id}:${a.startTime}:${a.endTime}`).sort().join('|').length,
  };
  return {
    takenAt: new Date().toISOString(),
    schemaFields: (schema.fields || []).map((f) => ({ name: f.name, type: f.type, interface: f.interface, target: f.target })),
    services,
    categories,
    staffServices,
    membershipBenefits,
    appointmentLines,
    appointmentsSummary: appointments.map((a) => ({ id: a.id, serviceId: a.serviceId, selectedServiceIds: a.selectedServiceIds, status: a.status, startTime: a.startTime, endTime: a.endTime })),
    usage,
    baseline,
  };
}

/** Which of the attributes the brief asks about the current schema already supports. */
function schemaSupport(fields) {
  const has = (n) => fields.some((f) => f.name === n);
  return {
    name: has('name'),
    description: has('description'),
    category: has('serviceCategory') || has('serviceCategoryId'),
    durationMinutes: has('durationMinutes'),
    price: has('price') ? `yes (${(fields.find((f) => f.name === 'price') || {}).type})` : false,
    active: has('active'),
    serviceType: has('serviceType'),
    promotionalAvailability: has('availableDays') || has('availableFrom'),
    membershipEligibility: has('membershipBenefits') ? 'via membershipBenefits (membership ↔ service, discount %, included quantity)' : false,
    packageSessionCounts: has('packageSessions'),
    sourceKey: has('sourceKey'),
    multipleCategories: has('listedInCategories'),
  };
}

module.exports = { collectState, schemaSupport };
