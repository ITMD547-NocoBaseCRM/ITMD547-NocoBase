// Staff appointment read-only – page controls (display only; the server refuses appointment changes from Staff
// through the role permissions, docs/rbac.md).
//
// Three custom JS fields save appointment changes directly and never checked permissions, so a Staff user saw
// working dropdowns that the server then refused:
//   - the inline status dropdown in the Appointments table ("Inline status dropdown for the Appointments table");
//   - the status dropdown in the appointment Details drawer ("Editable appointment status dropdown");
//   - the staff assignment dropdown in the Details drawer ("Availability-aware staff assignment").
// This patch adds an ACL check (appointments:update for the current role) and renders the plain value instead of the
// dropdown when the role may not update appointments. Admin, Manager and Receptionist are unchanged.
//
// It patches the code deployed on the page (found by each script's first line), not the files in scripts/ui, so it
// works whichever version of those scripts is deployed. Idempotent (marker).

const MARK = '/* BW-READONLY v1 */';
const CHECK = `${MARK}
// Read-only for roles that may not update appointments (Staff): no dropdown, just the value. The server refuses
// changes from those roles anyway (ACL); this only avoids offering a control that cannot work.
let CAN_EDIT = true;
try {
  if (ctx.acl && typeof ctx.acl.aclCheck === 'function') CAN_EDIT = !!(await ctx.acl.aclCheck({ dataSourceKey: 'main', resourceName: 'appointments', actionName: 'update' }));
} catch (err) { CAN_EDIT = true; }
`;

const TARGETS = [
  {
    key: 'table-status',
    head: '// Inline status dropdown for the Appointments table',
    edits: [
      ['const { Select, message } = ctx.libs.antd;', 'const { Select, Tag, message } = ctx.libs.antd;'],
      ["const record = (await ctx.getVar('ctx.record')) || {};", "const record = (await ctx.getVar('ctx.record')) || {};\n" + CHECK],
      ['ctx.render(e(StatusSelect));', "function StatusText() {\n  const label = (options.find((o) => o.value === record.status) || {}).label || record.status || '—';\n  return e(Tag, { style: { color: COLORS[record.status] || undefined, marginInlineEnd: 0 } }, label);\n}\nctx.render(CAN_EDIT ? e(StatusSelect) : e(StatusText));"],
    ],
  },
  {
    key: 'details-status',
    head: '// Editable appointment status dropdown for the Details drawer.',
    edits: [
      ['const { Select, message } = ctx.libs.antd;', 'const { Select, Tag, message } = ctx.libs.antd;'],
      ["const record = (await ctx.getVar('ctx.record')) || {};", "const record = (await ctx.getVar('ctx.record')) || {};\n" + CHECK],
      ['ctx.render(h(StatusDropdown));', "function StatusText() {\n  const label = (options.find((item) => item.value === record.status) || {}).label || record.status || '—';\n  return h(Tag, { style: { color: COLORS[record.status] || undefined, marginInlineEnd: 0 } }, label);\n}\nctx.render(CAN_EDIT ? h(StatusDropdown) : h(StatusText));"],
    ],
  },
  {
    key: 'details-staff',
    head: '// Availability-aware staff assignment in the appointment Details drawer.',
    edits: [
      ["const record = (await ctx.getVar('ctx.record')) || {};", "const record = (await ctx.getVar('ctx.record')) || {};\n" + CHECK],
      ['ctx.render(h(StaffAssignment));', "const staffName = (s) => (s ? [s.firstName, s.lastName].filter(Boolean).join(' ').trim() : '') || 'Unassigned';\nctx.render(CAN_EDIT ? h(StaffAssignment) : h('span', null, staffName(record.staff)));"],
    ],
  },
];

function patchControl(code) {
  const target = TARGETS.find((t) => code.trimStart().startsWith(t.head));
  if (!target) return null;
  if (code.includes(MARK)) return { key: target.key, code };
  const nl = code.includes('\r\n') ? '\r\n' : '\n';
  let out = code;
  for (const [fromLf, toLf] of target.edits) {
    const from = fromLf.split('\n').join(nl);
    const to = toLf.split('\n').join(nl);
    const at = out.indexOf(from);
    if (at < 0) throw new Error(`appointment-controls: ${target.key}: anchor not found: ${fromLf.slice(0, 50)}`);
    out = out.slice(0, at) + to + out.slice(at + from.length);
  }
  return { key: target.key, code: out };
}

async function applyAppointmentControls(request, { check = false, log = () => {} } = {}) {
  const call = async (action, opts) => {
    const r = await request(action, opts);
    if (!r.ok) throw new Error(`${action.split('?')[0]} failed (${r.status}): ${JSON.stringify(r.json && (r.json.errors || r.json)).slice(0, 300)}`);
    return r.json && r.json.data;
  };
  const all = [];
  for (let page = 1; page <= 20; page += 1) {
    const rows = (await call(`flowModels:list?pageSize=1000&page=${page}`)) || [];
    all.push(...rows);
    if (rows.length < 1000) break;
  }
  const changes = [];
  const found = {};
  for (const m of all) {
    const code = m.stepParams && m.stepParams.jsSettings && m.stepParams.jsSettings.runJs && m.stepParams.jsSettings.runJs.code;
    if (!code) continue;
    const patched = patchControl(code);
    if (!patched) continue;
    found[patched.key] = (found[patched.key] || 0) + 1;
    if (patched.code === code) continue;
    changes.push(`${patched.key}: ${m.uid}`);
    log(`${patched.key}: read-only for roles without appointments:update (${m.uid})`);
    if (!check) {
      const stepParams = { ...m.stepParams, jsSettings: { ...m.stepParams.jsSettings, runJs: { ...m.stepParams.jsSettings.runJs, code: patched.code } } };
      await call(`flowModels:update?filterByTk=${m.uid}`, { method: 'POST', body: { stepParams } });
    }
  }
  for (const t of TARGETS) if (!found[t.key]) throw new Error(`appointment-controls: no deployed "${t.key}" control found`);
  return { changes, found };
}

module.exports = { patchControl, applyAppointmentControls, MARK };
