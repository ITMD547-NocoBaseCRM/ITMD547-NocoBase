// BW-ATTENDANCE-ADMIN v1 – Attendance page for Admin and Manager.
//
// Summary cards for a day, exceptions (missed clock-ins, absences), correction requests to approve or reject,
// the attendance table (filters, sorting, pagination, CSV export), direct corrections with a mandatory reason,
// the audit trail of each record, and the attendance policy. All data comes from the attendance API
// (@parlour/plugin-crm), which checks the Admin / Manager role on the server for every action.

const { React } = ctx.libs;
const { Alert, Button, Card, Empty, Input, Modal, Select, Space, Spin, Switch, Table, Tag, Typography, message } = ctx.libs.antd;
const { useCallback, useEffect, useState } = React;
const h = React.createElement;

const call = async (action, data) => {
  const res = await ctx.api.request({ url: `attendance:${action}`, method: 'post', data: data || {}, skipNotify: true });
  return res && res.data && res.data.data;
};
const errText = (e) => (e && e.response && e.response.data && e.response.data.errors && e.response.data.errors[0] && e.response.data.errors[0].message) || (e && e.message) || 'Something went wrong.';
const TZ = 'America/Chicago';
const fmt = (v, o) => (v ? new Intl.DateTimeFormat('en-US', Object.assign({ timeZone: TZ }, o)).format(new Date(v)) : '—');
const tm = (v) => fmt(v, { hour: 'numeric', minute: '2-digit' });
const dt = (v) => fmt(v, { month: 'short', day: 'numeric' });
const hm = (min) => (min == null ? '—' : `${Math.floor(min / 60)}h ${String(Math.round(min % 60)).padStart(2, '0')}m`);
const todayYmd = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const STATUS = { clocked_in: ['green', 'Clocked in'], on_break: ['gold', 'On break'], clocked_out: ['default', 'Clocked out'], incomplete: ['red', 'Clock-out missed'] };
const statusTag = (s) => h(Tag, { color: (STATUS[s] || ['default'])[0] }, (STATUS[s] || [s, s])[1]);
const indicatorTags = (i) => [
  i.late && h(Tag, { key: 'l', color: 'orange' }, 'Late'), i.earlyDeparture && h(Tag, { key: 'e', color: 'orange' }, 'Left early'),
  i.extraTime && h(Tag, { key: 'x', color: 'blue' }, 'Extra'), i.unscheduled && h(Tag, { key: 'u', color: 'purple' }, 'Unscheduled'),
  i.missedClockOut && h(Tag, { key: 'm', color: 'red' }, 'Missed clock-out'), i.corrected && h(Tag, { key: 'c' }, 'Corrected'),
].filter(Boolean);
const toLocalInput = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const toIso = (s) => (s ? new Date(s).toISOString() : null);

const css = `
.bw-am{display:flex;flex-direction:column;gap:12px}
.bw-am-cards{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(min(100%,150px),1fr))}
.bw-am-card{border-radius:10px;padding:12px;background:var(--colorBgContainer,#fff);border:1px solid var(--colorBorderSecondary,#f0f0f0)}
.bw-am-card .v{font-size:22px;font-weight:600;line-height:1.2}
.bw-am-card .l{font-size:12px;opacity:.75}
.bw-am-filters{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.bw-am-filters > *{flex:0 1 auto}
.bw-am-field{display:flex;flex-direction:column;gap:4px;margin-bottom:10px}
.bw-am input[type=date],.bw-am-field input[type=datetime-local],.bw-am-field input[type=date]{padding:5px 8px;border:1px solid #d9d9d9;border-radius:6px;min-height:32px}
.bw-am-row{display:flex;gap:10px;padding:8px 0;border-top:1px solid var(--colorBorderSecondary,#f0f0f0);flex-wrap:wrap;align-items:flex-start}
.bw-am-row:first-of-type{border-top:0}
.bw-am-sub{font-size:12px;opacity:.7}
`;

function CorrectModal({ open, row, staff, onClose, onDone }) {
  const [v, setV] = useState({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  useEffect(() => { setErr(null); setV(row ? { in: toLocalInput(row.clockInAt), out: toLocalInput(row.clockOutAt) } : {}); }, [open, row && row.id]);
  const set = (k) => (e) => setV(Object.assign({}, v, { [k]: e && e.target ? e.target.value : e }));
  const save = async () => {
    setBusy(true); setErr(null);
    try {
      await call('correct', {
        attendanceId: row ? row.id : null, staffId: row ? null : v.staffId, reason: v.reason,
        clockInAt: toIso(v.in), clockOutAt: toIso(v.out), breakId: v.breakId || null, breakStartAt: toIso(v.bs), breakEndAt: toIso(v.be),
      });
      message.success('Attendance corrected. The original times are kept in the audit trail.');
      onDone(); onClose();
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  const field = (k, label, type) => h('label', { className: 'bw-am-field', key: k }, h('span', null, label), h('input', { type: type || 'datetime-local', value: v[k] || '', onChange: set(k) }));
  return h(Modal, { open, onCancel: onClose, onOk: save, confirmLoading: busy, okText: 'Save correction', title: row ? `Correct attendance: ${row.staffName}` : 'Add a missing attendance record', destroyOnClose: true },
    row ? null : h('label', { className: 'bw-am-field' }, h('span', null, 'Employee'), h(Select, { showSearch: true, optionFilterProp: 'label', value: v.staffId, onChange: set('staffId'), options: staff.map((s) => ({ value: s.id, label: s.name })) })),
    field('in', 'Clock-in'), field('out', 'Clock-out'),
    row && row.breaks.length ? h('label', { className: 'bw-am-field' }, h('span', null, 'Break to correct (optional)'), h(Select, { allowClear: true, value: v.breakId, onChange: (b) => { const br = row.breaks.find((x) => x.id === b); setV(Object.assign({}, v, { breakId: b, bs: br ? toLocalInput(br.startedAt) : '', be: br ? toLocalInput(br.endedAt) : '' })); }, options: row.breaks.map((b) => ({ value: b.id, label: `${tm(b.startedAt)} – ${b.endedAt ? tm(b.endedAt) : 'open'}` })) })) : null,
    field('bs', v.breakId ? 'Break start' : 'Add a break: start (optional)'), field('be', v.breakId ? 'Break end' : 'Add a break: end (optional)'),
    h('label', { className: 'bw-am-field' }, h('span', null, 'Reason (required)'), h(Input.TextArea, { rows: 2, maxLength: 1000, value: v.reason || '', onChange: set('reason') })),
    h(Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, 'Times are in this device\'s time zone. Overlapping sessions are refused.'),
    err ? h(Alert, { type: 'error', message: err, style: { marginTop: 8 } }) : null);
}

function AuditModal({ open, row, onClose }) {
  const [rows, setRows] = useState(null);
  useEffect(() => { if (!open || !row) return; setRows(null); call('auditTrail', { attendanceId: row.id }).then((d) => setRows(d.items), (e) => setRows([{ action: 'error', reason: errText(e) }])); }, [open, row && row.id]);
  const summarize = (x) => (x && typeof x === 'object' ? ['clockInAt', 'clockOutAt', 'workedMinutes', 'breakMinutes'].filter((k) => x[k] != null).map((k) => `${k}: ${/At$/.test(k) ? fmt(x[k], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : x[k]}`).join(' · ') : '');
  return h(Modal, { open, onCancel: onClose, footer: null, title: row ? `Audit trail: ${row.staffName}, ${dt(row.clockInAt)}` : '' },
    !rows ? h(Spin, null) : rows.length ? rows.map((r, i) => h('div', { key: i, className: 'bw-am-row' },
      h('div', { style: { minWidth: 110 } }, h(Tag, null, r.action), h('div', { className: 'bw-am-sub' }, fmt(r.at, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))),
      h('div', { style: { flex: 1, minWidth: 0 } }, h('div', null, r.actor || ''), r.reason ? h('div', { className: 'bw-am-sub' }, `Reason: ${r.reason}`) : null,
        r.before ? h('div', { className: 'bw-am-sub' }, `Before: ${summarize(r.before)}`) : null, r.after ? h('div', { className: 'bw-am-sub' }, `After: ${summarize(r.after)}`) : null))) : h(Empty, null));
}

function SettingsModal({ open, onClose }) {
  const [v, setV] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) call('settings').then(setV, (e) => message.error(errText(e))); }, [open]);
  const num = (k, label, help) => h('label', { className: 'bw-am-field', key: k }, h('span', null, label), h(Input, { type: 'number', min: 0, value: v ? v[k] : '', onChange: (e) => setV(Object.assign({}, v, { [k]: e.target.value === '' ? '' : Number(e.target.value) })) }), help ? h('span', { className: 'bw-am-sub' }, help) : null);
  const save = async () => { setBusy(true); try { setV(await call('updateSettings', v)); message.success('Attendance policy saved.'); onClose(); } catch (e) { message.error(errText(e)); } finally { setBusy(false); } };
  return h(Modal, { open, onCancel: onClose, onOk: save, confirmLoading: busy, okText: 'Save', title: 'Attendance policy' },
    !v ? h(Spin, null) : h('div', null,
      num('lateGraceMinutes', 'Late arrival grace (minutes)', 'Clock-ins up to this long after the shift start count as on time.'),
      num('earlyGraceMinutes', 'Early departure grace (minutes)'),
      num('missedClockInMinutes', 'Flag a missed clock-in after (minutes from shift start)'),
      num('missedClockOutMinutes', 'Flag a missed clock-out after (minutes from shift end)'),
      num('shiftMatchMinutes', 'Early clock-ins belong to the shift up to (minutes before it starts)'),
      h('label', { className: 'bw-am-field' }, h('span', null, 'Notify Admin/Manager of routine on-time clock-ins and clock-outs'), h(Switch, { checked: !!v.notifyRoutine, onChange: (c) => setV(Object.assign({}, v, { notifyRoutine: c })) })),
      h(Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, 'Late arrivals, early departures, missed clock-ins and clock-outs, absences, unscheduled attendance and correction requests are always notified.')));
}

function Requests({ reload, onChanged }) {
  const [status, setStatus] = useState('pending');
  const [rows, setRows] = useState(null);
  const load = useCallback(() => { setRows(null); call('requests', { status }).then((d) => setRows(d.items), (e) => { message.error(errText(e)); setRows([]); }); }, [status]);
  useEffect(() => { load(); }, [load, reload]);
  const decide = (q, decision) => {
    let response = '';
    Modal.confirm({
      title: decision === 'approve' ? `Approve: ${q.typeLabel}?` : `Reject: ${q.typeLabel}?`,
      content: h('div', null,
        h('p', { className: 'bw-am-sub' }, decision === 'approve' ? 'The proposed times are applied, metrics are recalculated and the original times stay in the audit trail.' : 'The employee is told why.'),
        h(Input.TextArea, { rows: 2, placeholder: decision === 'approve' ? 'Note to the employee (optional)' : 'Reason (required)', onChange: (e) => { response = e.target.value; } })),
      okText: decision === 'approve' ? 'Approve' : 'Reject', okButtonProps: decision === 'reject' ? { danger: true } : undefined,
      onOk: async () => { try { await call('review', { requestId: q.id, decision, response }); message.success(decision === 'approve' ? 'Approved and applied.' : 'Rejected.'); load(); onChanged(); } catch (e) { message.error(errText(e)); throw e; } },
    });
  };
  const times = (q) => [q.proposedClockInAt && `in ${fmt(q.proposedClockInAt, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`, q.proposedClockOutAt && `out ${fmt(q.proposedClockOutAt, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`,
    q.proposedBreakStartAt && `break ${tm(q.proposedBreakStartAt)}–${tm(q.proposedBreakEndAt)}`].filter(Boolean).join(' · ');
  return h(Card, { size: 'small', title: 'Correction requests', extra: h(Select, { size: 'small', value: status, onChange: setStatus, options: [['pending', 'Pending'], ['approved', 'Approved'], ['rejected', 'Rejected']].map(([value, label]) => ({ value, label })) }) },
    !rows ? h(Spin, null) : rows.length ? rows.map((q) => h('div', { key: q.id, className: 'bw-am-row' },
      h('div', { style: { flex: 1, minWidth: 0 } }, h('div', null, h('b', null, q.staffName), ' · ', q.typeLabel), h('div', { className: 'bw-am-sub' }, `${times(q)} · sent ${dt(q.submittedAt)}`), h('div', { className: 'bw-am-sub' }, `Reason: ${q.reason}`),
        q.response ? h('div', { className: 'bw-am-sub' }, `Response (${q.reviewedBy || ''}): ${q.response}`) : null),
      q.status === 'pending' ? h(Space, null, h(Button, { size: 'small', type: 'primary', onClick: () => decide(q, 'approve') }, 'Approve'), h(Button, { size: 'small', danger: true, onClick: () => decide(q, 'reject') }, 'Reject')) : h(Tag, { color: q.status === 'approved' ? 'green' : 'red' }, q.status))) : h(Empty, { image: Empty.PRESENTED_IMAGE_SIMPLE, description: 'No requests' }));
}

function AttendanceAdmin() {
  const [date, setDate] = useState(todayYmd());
  const [summary, setSummary] = useState(null);
  const [f, setF] = useState({ from: todayYmd(), to: todayYmd(), search: '', staffId: undefined, status: undefined, indicator: undefined, scheduled: undefined, sort: 'clockInAt', order: 'desc', page: 1, pageSize: 20 });
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [reload, setReload] = useState(0);
  const [modal, setModal] = useState({ kind: null, row: null });
  const loadSummary = useCallback(() => call('summary', { date }).then(setSummary, (e) => setError(errText(e))), [date]);
  const loadList = useCallback(() => { setLoading(true); call('list', f).then((d) => { setData(d); setError(null); }, (e) => setError(errText(e))).finally(() => setLoading(false)); }, [f]);
  useEffect(() => { loadSummary(); }, [loadSummary, reload]);
  useEffect(() => { loadList(); }, [loadList, reload]);
  const refresh = () => setReload((r) => r + 1);
  const upd = (patch) => setF(Object.assign({}, f, { page: 1 }, patch));
  const [download, setDownload] = useState(null);
  const exportCsv = async () => {
    try {
      const { filename, csv } = await call('exportCsv', f);
      if (download) URL.revokeObjectURL(download.url);
      // The file is offered as a download link rendered by this block (no direct page writes).
      setDownload({ url: URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })), filename });
    } catch (e) { message.error(errText(e)); }
  };
  if (error && !data && !summary) return h(Alert, { type: 'error', showIcon: true, message: 'Attendance', description: error });
  const c = summary ? summary.cards : null;
  const card = (v, l, color) => h('div', { className: 'bw-am-card', key: l }, h('div', { className: 'v', style: color ? { color } : null }, v), h('div', { className: 'l' }, l));
  const sortOrder = (k) => (f.sort === k ? (f.order === 'asc' ? 'ascend' : 'descend') : null);
  const columns = [
    { title: 'Employee', dataIndex: 'staffName', key: 'staffName', sorter: true, sortOrder: sortOrder('staffName'), fixed: 'left', width: 140 },
    { title: 'Date', dataIndex: 'workDate', key: 'workDate', sorter: true, sortOrder: sortOrder('workDate'), width: 100 },
    { title: 'Scheduled', key: 'sched', width: 130, render: (_, r) => (r.scheduledStartAt ? `${tm(r.scheduledStartAt)} – ${tm(r.scheduledEndAt)}` : h(Tag, { color: 'purple' }, 'Unscheduled')) },
    { title: 'In', dataIndex: 'clockInAt', key: 'clockInAt', sorter: true, sortOrder: sortOrder('clockInAt'), width: 90, render: (v) => tm(v) },
    { title: 'Out', dataIndex: 'clockOutAt', key: 'clockOutAt', sorter: true, sortOrder: sortOrder('clockOutAt'), width: 90, render: (v) => (v ? tm(v) : '—') },
    { title: 'Break', dataIndex: 'breakMinutes', key: 'breakMinutes', sorter: true, sortOrder: sortOrder('breakMinutes'), width: 80, render: hm },
    { title: 'Worked', dataIndex: 'workedMinutes', key: 'workedMinutes', sorter: true, sortOrder: sortOrder('workedMinutes'), width: 90, render: hm },
    { title: 'Late', dataIndex: 'lateMinutes', key: 'lateMinutes', sorter: true, sortOrder: sortOrder('lateMinutes'), width: 70, render: (v) => (v ? `${v}m` : '—') },
    { title: 'Early out', dataIndex: 'earlyDepartureMinutes', key: 'earlyDepartureMinutes', sorter: true, sortOrder: sortOrder('earlyDepartureMinutes'), width: 85, render: (v) => (v ? `${v}m` : '—') },
    { title: 'Extra', dataIndex: 'extraMinutes', key: 'extraMinutes', sorter: true, sortOrder: sortOrder('extraMinutes'), width: 80, render: (v) => (v ? hm(v) : '—') },
    { title: 'Status', dataIndex: 'status', key: 'status', sorter: true, sortOrder: sortOrder('status'), width: 120, render: statusTag },
    { title: 'Indicators', key: 'ind', width: 170, render: (_, r) => h(Space, { size: 2, wrap: true }, indicatorTags(r.indicators)) },
    { title: '', key: 'act', width: 150, fixed: 'right', render: (_, r) => h(Space, { size: 4 }, h(Button, { size: 'small', onClick: () => setModal({ kind: 'correct', row: r }) }, 'Correct'), h(Button, { size: 'small', type: 'link', onClick: () => setModal({ kind: 'audit', row: r }) }, 'History')) },
  ];
  return h('div', { className: 'bw-am' }, h('style', null, css),
    h('div', { className: 'bw-am-filters' }, h(Typography.Title, { level: 5, style: { margin: 0 } }, 'Today at a glance'),
      h('input', { type: 'date', 'aria-label': 'Summary date', value: date, onChange: (e) => setDate(e.target.value || todayYmd()) }),
      h(Button, { onClick: refresh }, 'Refresh'), h(Button, { onClick: () => setModal({ kind: 'settings' }) }, 'Attendance policy')),
    c ? h('div', { className: 'bw-am-cards' },
      card(c.scheduledEmployees, 'Scheduled employees'), card(c.clockedIn, 'Clocked in now', '#389e0d'), card(c.onBreak, 'On break now', '#d48806'), card(c.clockedOut, 'Clocked out'),
      card(c.lateArrivals, 'Late arrivals', c.lateArrivals ? '#d4380d' : null), card(c.missedClockIns, 'Missed clock-ins', c.missedClockIns ? '#cf1322' : null),
      card(c.missedClockOuts, 'Missed clock-outs', c.missedClockOuts ? '#cf1322' : null), card(c.absent, 'Absent', c.absent ? '#cf1322' : null),
      card(hm(c.workedMinutes), 'Total worked'), card(c.pendingRequests, 'Pending corrections', c.pendingRequests ? '#d48806' : null)) : h(Spin, null),
    summary && summary.exceptions.length ? h(Card, { size: 'small', title: `Exceptions on ${summary.date}` },
      summary.exceptions.map((x) => h('div', { key: x.id, className: 'bw-am-row' }, h(Tag, { color: x.kind === 'absent' ? 'red' : 'volcano' }, x.kind === 'absent' ? 'Absent' : 'Missed clock-in'), h('span', null, x.staffName), h('span', { className: 'bw-am-sub' }, `shift ${tm(x.scheduledStartAt)} – ${tm(x.scheduledEndAt)}`), x.resolved ? h(Tag, { color: 'green' }, 'Resolved') : null))) : null,
    h(Requests, { reload, onChanged: refresh }),
    h(Card, { size: 'small', title: 'Attendance records', extra: h(Space, { wrap: true }, h(Button, { size: 'small', onClick: () => setModal({ kind: 'correct', row: null }) }, 'Add missing record'), h(Button, { size: 'small', onClick: exportCsv }, 'Export CSV'), download ? h('a', { href: download.url, download: download.filename }, `Download ${download.filename}`) : null) },
      h('div', { className: 'bw-am-filters', style: { marginBottom: 10 } },
        h(Input.Search, { allowClear: true, placeholder: 'Search employee', style: { width: 180 }, onSearch: (v) => upd({ search: v }) }),
        h(Select, { allowClear: true, placeholder: 'Employee', style: { minWidth: 150 }, showSearch: true, optionFilterProp: 'label', value: f.staffId, onChange: (v) => upd({ staffId: v }), options: (data ? data.staff : []).map((s) => ({ value: s.id, label: s.name })) }),
        h(Select, { allowClear: true, placeholder: 'Status', style: { minWidth: 130 }, value: f.status, onChange: (v) => upd({ status: v }), options: Object.keys(STATUS).map((k) => ({ value: k, label: STATUS[k][1] })) }),
        h(Select, { allowClear: true, placeholder: 'Indicator', style: { minWidth: 140 }, value: f.indicator, onChange: (v) => upd({ indicator: v }), options: [['late', 'Late'], ['earlyDeparture', 'Left early'], ['extraTime', 'Extra time'], ['unscheduled', 'Unscheduled'], ['missedClockOut', 'Missed clock-out'], ['corrected', 'Corrected']].map(([value, label]) => ({ value, label })) }),
        h(Select, { allowClear: true, placeholder: 'Scheduled?', style: { minWidth: 130 }, value: f.scheduled, onChange: (v) => upd({ scheduled: v }), options: [['scheduled', 'Scheduled'], ['unscheduled', 'Unscheduled']].map(([value, label]) => ({ value, label })) }),
        h('input', { type: 'date', 'aria-label': 'From', value: f.from, onChange: (e) => upd({ from: e.target.value || todayYmd() }) }),
        h('input', { type: 'date', 'aria-label': 'To', value: f.to, onChange: (e) => upd({ to: e.target.value || f.from }) })),
      error ? h(Alert, { type: 'error', message: error, style: { marginBottom: 8 } }) : null,
      h(Table, {
        size: 'small', rowKey: 'id', loading, columns, dataSource: data ? data.items : [], scroll: { x: 1300 },
        pagination: { current: f.page, pageSize: f.pageSize, total: data ? data.total : 0, showSizeChanger: true, showTotal: (t) => `${t} records` },
        onChange: (p, _filters, sorter) => setF(Object.assign({}, f, { page: p.current, pageSize: p.pageSize, sort: sorter && sorter.order ? sorter.columnKey : 'clockInAt', order: sorter && sorter.order === 'ascend' ? 'asc' : 'desc' })),
        locale: { emptyText: 'No attendance records for these filters' },
      })),
    h(CorrectModal, { open: modal.kind === 'correct', row: modal.row, staff: data ? data.staff : [], onClose: () => setModal({ kind: null }), onDone: refresh }),
    h(AuditModal, { open: modal.kind === 'audit', row: modal.row, onClose: () => setModal({ kind: null }) }),
    h(SettingsModal, { open: modal.kind === 'settings', onClose: () => { setModal({ kind: null }); refresh(); } }));
}

ctx.render(h(AttendanceAdmin));
