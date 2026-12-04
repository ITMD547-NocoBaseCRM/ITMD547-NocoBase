// BW-MY-ATTENDANCE v2 – "My Attendance": clock in/out, breaks, today's activity, history and correction requests.
//
// Runs in NocoBase's JS block runtime (My Workspace page and the My Attendance page). Everything goes through the
// attendance API (@parlour/plugin-crm): the server resolves the employee from the signed-in user, stamps every
// time with its own clock, and keeps the attendance state. Nothing here is the source of truth: the page only
// shows what the server returns (so the state survives refreshes, closed browsers, other devices and sign-outs).
//
// On-site verification (v2): when the server says an action needs it (`me.verification`), the camera scanner from
// the CRM plugin (window.__bwAttendance.openQrScanner) reads the kiosk QR code and the text is sent with the action.
// The server validates the code and the studio network; this page cannot skip either check.

const { React } = ctx.libs;
const { Alert, Button, Empty, Input, Modal, Select, Space, Spin, Table, Tag, Typography, message } = ctx.libs.antd;
const { useCallback, useEffect, useRef, useState } = React;
const h = React.createElement;

const call = async (action, data) => {
  const res = await ctx.api.request({ url: `attendance:${action}`, method: 'post', data: data || {}, skipNotify: true });
  return res && res.data && res.data.data;
};
const errCode = (e) => (e && e.response && e.response.data && e.response.data.errors && e.response.data.errors[0] && e.response.data.errors[0].code) || null;
const errText = (e) => (e && e.response && e.response.data && e.response.data.errors && e.response.data.errors[0] && e.response.data.errors[0].message) || (e && e.message) || 'Something went wrong.';

const VERIFY_ERRORS = ['qr_missing', 'qr_invalid', 'qr_expired', 'qr_used', 'kiosk_unavailable', 'network', 'network_unconfigured'];
const ACTION_KEY = { clockIn: 'clock_in', clockOut: 'clock_out', startBreak: 'break_start', endBreak: 'break_end' };
const ACTION_LABEL = { clockIn: 'clock in', clockOut: 'clock out', startBreak: 'start your break', endBreak: 'end your break' };

/** Scans the kiosk code when the action needs it. Resolves {} (nothing needed), { qr } or null (cancelled / no scanner). */
async function onsiteData(verification, action) {
  const req = (verification && verification[ACTION_KEY[action]]) || {};
  if (!req.qr) return {};
  const scanner = window.__bwAttendance && window.__bwAttendance.openQrScanner;
  if (!scanner) { message.error('The QR scanner is not available. Reload the page and try again.'); return null; }
  const text = await scanner({ title: `Scan the kiosk code to ${ACTION_LABEL[action]}` });
  return text ? { qr: text } : null;
}

const fmt = (tz, v, o) => (v ? new Intl.DateTimeFormat('en-US', Object.assign({ timeZone: tz }, o)).format(new Date(v)) : '—');
const tm = (tz, v) => fmt(tz, v, { hour: 'numeric', minute: '2-digit' });
const dt = (tz, v) => fmt(tz, v, { weekday: 'short', month: 'short', day: 'numeric' });
const hm = (min) => (min == null ? '—' : `${Math.floor(min / 60)}h ${String(Math.round(min % 60)).padStart(2, '0')}m`);
const clock = (sec) => {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
const STATUS = { clocked_in: ['green', 'Clocked in'], on_break: ['gold', 'On break'], clocked_out: ['default', 'Clocked out'], incomplete: ['red', 'Clock-out missed'] };
const statusTag = (s) => h(Tag, { color: (STATUS[s] || ['default'])[0] }, (STATUS[s] || [s, s])[1]);
const indicatorTags = (i) => [
  i.late && h(Tag, { key: 'l', color: 'orange' }, 'Late'),
  i.earlyDeparture && h(Tag, { key: 'e', color: 'orange' }, 'Left early'),
  i.extraTime && h(Tag, { key: 'x', color: 'blue' }, 'Extra time'),
  i.unscheduled && h(Tag, { key: 'u', color: 'purple' }, 'Unscheduled'),
  i.missedClockOut && h(Tag, { key: 'm', color: 'red' }, 'Missed clock-out'),
  i.corrected && h(Tag, { key: 'c' }, 'Corrected'),
].filter(Boolean);

const css = `
.bw-att{display:flex;flex-direction:column;gap:12px;margin-bottom:12px}
.bw-att-card{background:var(--colorBgContainer,#fff);border:1px solid var(--colorBorderSecondary,#f0f0f0);border-radius:12px;padding:16px;min-width:0}
.bw-att-card h4{margin:0 0 10px;font-size:15px;font-weight:600}
.bw-att-top{display:flex;flex-wrap:wrap;gap:12px;justify-content:space-between;align-items:flex-start}
.bw-att-timer{font-size:clamp(28px,7vw,40px);font-weight:600;font-variant-numeric:tabular-nums;line-height:1.1}
.bw-att-grid{display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(min(100%,100px),1fr));margin-top:12px}
.bw-att-kpi{border-radius:8px;padding:10px;background:var(--colorFillQuaternary,#fafafa)}
.bw-att-kpi .v{font-size:16px;font-weight:600}
.bw-att-kpi .l{font-size:12px;opacity:.7}
.bw-att-actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:14px}
.bw-att-actions .ant-btn{min-height:52px;min-width:150px;font-size:16px;border-radius:10px;flex:1 1 150px}
.bw-att-row{display:flex;gap:10px;padding:8px 0;border-top:1px solid var(--colorBorderSecondary,#f0f0f0);flex-wrap:wrap}
.bw-att-row:first-of-type{border-top:0}
.bw-att-sub{font-size:12px;opacity:.7}
.bw-att-field{display:flex;flex-direction:column;gap:4px;margin-bottom:10px}
.bw-att-field input[type=datetime-local],.bw-att-field input[type=date]{padding:6px 8px;border:1px solid #d9d9d9;border-radius:6px;min-height:36px}
.bw-att-hist .ant-table{font-size:13px}
`;

function useServerClock(serverNow) {
  // Offset between the server's clock and this device's, from the last response: the timer always counts from
  // server timestamps, never from when this page was opened.
  const offset = useRef(0);
  useEffect(() => { if (serverNow) offset.current = new Date(serverNow).getTime() - Date.now(); }, [serverNow]);
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 1000); return () => clearInterval(t); }, []);
  return () => Date.now() + offset.current;
}

function CorrectionModal({ open, onClose, session, tz, onDone }) {
  const [type, setType] = useState(session ? (session.clockOutAt ? 'wrong_clock_out' : 'forgot_clock_out') : 'forgot_clock_in');
  const [v, setV] = useState({});
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  useEffect(() => { setType(session ? (session.clockOutAt ? 'wrong_clock_out' : 'forgot_clock_out') : 'forgot_clock_in'); setV({}); setReason(''); setErr(null); }, [open, session && session.id]);
  const types = session
    ? [['wrong_clock_in', 'Incorrect clock-in time'], ['wrong_clock_out', 'Incorrect clock-out time'], ['forgot_clock_out', 'Forgot to clock out'], ['wrong_break', 'Incorrect break record']]
    : [['forgot_clock_in', 'Forgot to clock in'], ['missing_record', 'Missing attendance record']];
  const needIn = ['forgot_clock_in', 'missing_record', 'wrong_clock_in'].includes(type);
  const needOut = ['forgot_clock_in', 'missing_record', 'wrong_clock_out', 'forgot_clock_out'].includes(type);
  const needBreak = type === 'wrong_break';
  const field = (key, label) => h('label', { className: 'bw-att-field', key }, h('span', null, label), h('input', { type: 'datetime-local', value: v[key] || '', onChange: (e) => setV(Object.assign({}, v, { [key]: e.target.value })) }));
  const toIso = (s) => (s ? new Date(s).toISOString() : null);
  const submit = async () => {
    setBusy(true); setErr(null);
    try {
      const brk = needBreak && session && session.breaks && session.breaks.length ? session.breaks[0] : null;
      await call('requestCorrection', {
        type, reason, attendanceId: session ? session.id : null, breakId: needBreak && v.breakId ? v.breakId : brk ? brk.id : null,
        proposedClockInAt: needIn ? toIso(v.in) : null, proposedClockOutAt: needOut ? toIso(v.out) : null,
        proposedBreakStartAt: needBreak ? toIso(v.bs) : null, proposedBreakEndAt: needBreak ? toIso(v.be) : null,
      });
      message.success('Correction request sent to your manager.');
      onDone(); onClose();
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return h(Modal, { open, onCancel: onClose, title: 'Request an attendance correction', onOk: submit, okText: 'Send request', confirmLoading: busy, destroyOnClose: true },
    session ? h(Typography.Paragraph, { type: 'secondary' }, `Session ${dt(tz, session.clockInAt)}, ${tm(tz, session.clockInAt)} – ${session.clockOutAt ? tm(tz, session.clockOutAt) : 'open'}`) : null,
    h('label', { className: 'bw-att-field' }, h('span', null, 'What needs correcting?'), h(Select, { value: type, onChange: setType, options: types.map(([value, label]) => ({ value, label })) })),
    needIn ? field('in', 'Correct clock-in time') : null,
    needOut ? field('out', 'Correct clock-out time') : null,
    needBreak && session && session.breaks && session.breaks.length > 1
      ? h('label', { className: 'bw-att-field' }, h('span', null, 'Which break?'), h(Select, { value: v.breakId || session.breaks[0].id, onChange: (b) => setV(Object.assign({}, v, { breakId: b })), options: session.breaks.map((b) => ({ value: b.id, label: `${tm(tz, b.startedAt)} – ${b.endedAt ? tm(tz, b.endedAt) : 'open'}` })) }))
      : null,
    needBreak ? field('bs', 'Correct break start') : null,
    needBreak ? field('be', 'Correct break end') : null,
    h('label', { className: 'bw-att-field' }, h('span', null, 'Reason'), h(Input.TextArea, { rows: 3, maxLength: 1000, value: reason, onChange: (e) => setReason(e.target.value) })),
    h(Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, 'Times are in this device\'s time zone. Your manager reviews every request; the original times are kept.'),
    err ? h(Alert, { type: 'error', message: err, style: { marginTop: 10 } }) : null);
}

function History({ tz, refreshKey }) {
  const [period, setPeriod] = useState('week');
  const [custom, setCustom] = useState({ from: '', to: '' });
  const [state, setState] = useState({ loading: true, data: null, error: null });
  const [correct, setCorrect] = useState({ open: false, session: null });
  const load = useCallback(async () => {
    if (period === 'custom' && !(custom.from && custom.to)) return;
    setState((s) => Object.assign({}, s, { loading: true, error: null }));
    try { setState({ loading: false, data: await call('history', { period, from: custom.from, to: custom.to }), error: null }); }
    catch (e) { setState({ loading: false, data: null, error: errText(e) }); }
  }, [period, custom.from, custom.to]);
  useEffect(() => { load(); }, [load, refreshKey]);
  const d = state.data;
  const columns = [
    { title: 'Date', key: 'd', render: (_, r) => dt(tz, r.clockInAt) },
    { title: 'Scheduled', key: 's', render: (_, r) => (r.scheduledStartAt ? `${tm(tz, r.scheduledStartAt)} – ${tm(tz, r.scheduledEndAt)}` : 'Unscheduled') },
    { title: 'In', key: 'i', render: (_, r) => tm(tz, r.clockInAt) },
    { title: 'Out', key: 'o', render: (_, r) => (r.clockOutAt ? tm(tz, r.clockOutAt) : '—') },
    { title: 'Break', key: 'b', render: (_, r) => hm(r.breakMinutes) },
    { title: 'Worked', key: 'w', render: (_, r) => hm(r.workedMinutes) },
    { title: 'Status', key: 'st', render: (_, r) => h(Space, { size: 2, wrap: true }, statusTag(r.status), indicatorTags(r.indicators), r.lateMinutes ? h(Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, `${r.lateMinutes}m late`) : null, r.extraMinutes ? h(Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, `+${hm(r.extraMinutes)}`) : null) },
    { title: '', key: 'a', render: (_, r) => h(Button, { size: 'small', type: 'link', onClick: () => setCorrect({ open: true, session: r }) }, 'Request correction') },
  ];
  return h('div', { className: 'bw-att-card bw-att-hist' },
    h('div', { className: 'bw-att-top' }, h('h4', null, 'My attendance history'),
      h(Space, { wrap: true },
        h(Select, { value: period, onChange: setPeriod, style: { minWidth: 140 }, options: [['today', 'Today'], ['week', 'This week'], ['month', 'This month'], ['lastMonth', 'Last month'], ['custom', 'Custom range']].map(([value, label]) => ({ value, label })) }),
        period === 'custom' ? h('input', { type: 'date', 'aria-label': 'From', value: custom.from, onChange: (e) => setCustom(Object.assign({}, custom, { from: e.target.value })) }) : null,
        period === 'custom' ? h('input', { type: 'date', 'aria-label': 'To', value: custom.to, onChange: (e) => setCustom(Object.assign({}, custom, { to: e.target.value })) }) : null,
        h(Button, { onClick: () => setCorrect({ open: true, session: null }) }, 'Report a missing record'))),
    state.error ? h(Alert, { type: 'error', message: state.error }) : null,
    d ? h(Typography.Paragraph, { style: { margin: '6px 0' } }, `${d.range.from} to ${d.range.to}: worked `, h('b', null, hm(d.totals.workedMinutes)), ' · breaks ', h('b', null, hm(d.totals.breakMinutes))) : null,
    h(Table, { size: 'small', rowKey: 'id', loading: state.loading, columns, dataSource: d ? d.sessions : [], pagination: { pageSize: 10, hideOnSinglePage: true }, scroll: { x: 720 }, locale: { emptyText: 'No attendance in this period' } }),
    d && d.requests.length ? h('div', { style: { marginTop: 12 } }, h('h4', null, 'My correction requests'),
      d.requests.map((q) => h('div', { key: q.id, className: 'bw-att-row' },
        h('div', { style: { flex: 1, minWidth: 0 } }, h('div', null, q.typeLabel, ' ', h(Tag, { color: q.status === 'approved' ? 'green' : q.status === 'rejected' ? 'red' : 'gold' }, q.status)),
          h('div', { className: 'bw-att-sub' }, `Sent ${dt(tz, q.submittedAt)} · ${q.reason}`), q.response ? h('div', { className: 'bw-att-sub' }, `Manager: ${q.response}`) : null)))) : null,
    h(CorrectionModal, { open: correct.open, session: correct.session, tz, onClose: () => setCorrect({ open: false, session: null }), onDone: load }));
}

function MyAttendance() {
  const [state, setState] = useState({ loading: true, data: null, error: null });
  const [busy, setBusy] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [verifyError, setVerifyError] = useState(null); // { action, data, okText, code, message }
  const [correctOpen, setCorrectOpen] = useState(false);
  const load = useCallback(async () => {
    try { setState({ loading: false, data: await call('me'), error: null }); }
    catch (e) { setState({ loading: false, data: null, error: errText(e) }); }
  }, []);
  useEffect(() => { load(); const t = setInterval(load, 60000); const onFocus = () => load(); window.addEventListener('focus', onFocus); return () => { clearInterval(t); window.removeEventListener('focus', onFocus); }; }, [load]);
  const d = state.data;
  const now = useServerClock(d && d.serverNow);
  if (state.loading) return h('div', { className: 'bw-att' }, h('style', null, css), h('div', { className: 'bw-att-card' }, h(Spin, null)));
  if (state.error) return h('div', { className: 'bw-att' }, h('style', null, css), h(Alert, { type: 'info', showIcon: true, message: 'My Attendance', description: state.error }));
  const tz = d.timeZone;

  const act = async (action, data, okText) => {
    if (busy) return;
    setBusy(true);
    try {
      const extra = await onsiteData(d.verification, action);
      if (extra === null) return;
      const next = await call(action, Object.assign({}, data || {}, extra));
      setVerifyError(null);
      setState({ loading: false, data: next, error: null });
      setRefreshKey((k) => k + 1);
      if (next && next.already) message.info('Already done — showing your current status.');
      else if (okText) message.success(okText);
    } catch (e) {
      const code = errCode(e);
      if (VERIFY_ERRORS.includes(code)) setVerifyError({ action, data, okText, code, message: errText(e) });
      else message.error(errText(e));
      load();
    } finally { setBusy(false); }
  };
  const needs = (action) => (d.verification && d.verification[ACTION_KEY[action]]) || {};
  const clockOut = async () => {
    let upcoming = [];
    try { upcoming = ((await call('clockOutCheck')) || {}).upcomingAppointments || []; } catch (e) { /* the warning is best-effort */ }
    const onBreak = d.status === 'on_break';
    Modal.confirm({
      title: onBreak ? 'End your break and clock out?' : 'Clock out now?',
      okText: onBreak ? 'End break and clock out' : 'Clock out',
      content: h('div', null,
        h('p', null, `Clock-out time: now (${tm(tz, now())}).`),
        upcoming.length ? h(Alert, { type: 'warning', showIcon: true, message: `You still have ${upcoming.length} appointment${upcoming.length > 1 ? 's' : ''} today`, description: h('ul', { style: { margin: 0, paddingLeft: 18 } }, upcoming.map((a) => h('li', { key: a.id }, `${tm(tz, a.startTime)} · ${a.customer}${a.services.length ? ' · ' + a.services.join(', ') : ''}`))) }) : null),
      onOk: () => act('clockOut', { endBreak: onBreak }, 'Clocked out.'),
    });
  };

  const c = d.current;
  const worked = c
    ? (now() - new Date(c.clockInAt).getTime() - c.breaks.reduce((a, b) => a + ((b.endedAt ? new Date(b.endedAt).getTime() : now()) - new Date(b.startedAt).getTime()), 0)) / 1000
    : (d.totals.workedMinutes || 0) * 60;
  const breakSec = c ? c.breaks.reduce((a, b) => a + ((b.endedAt ? new Date(b.endedAt).getTime() : now()) - new Date(b.startedAt).getTime()), 0) / 1000 : (d.totals.breakMinutes || 0) * 60;
  const last = c || d.sessions[d.sessions.length - 1] || null;
  const shift = d.shifts[0] || null;
  const nextActions = d.status === 'clocked_out' ? ['clockIn'] : d.status === 'on_break' ? ['endBreak', 'clockOut'] : ['startBreak', 'clockOut'];
  const verifyHint = nextActions.some((a) => needs(a).qr)
    ? 'Scan the QR code on the studio kiosk when you ' + nextActions.filter((a) => needs(a).qr).map((a) => ACTION_LABEL[a]).join(' or ') + '.'
    : nextActions.some((a) => needs(a).network) ? 'Be connected to the studio Wi-Fi to ' + nextActions.filter((a) => needs(a).network).map((a) => ACTION_LABEL[a]).join(' or ') + '.' : null;
  const actions = d.status === 'clocked_out'
    ? [h(Button, { key: 'in', type: 'primary', size: 'large', loading: busy, onClick: () => act('clockIn', null, 'Clocked in.') }, 'Clock in')]
    : d.status === 'on_break'
      ? [h(Button, { key: 'eb', type: 'primary', size: 'large', loading: busy, onClick: () => act('endBreak', null, 'Break ended.') }, 'End break'), h(Button, { key: 'out', size: 'large', danger: true, disabled: busy, onClick: clockOut }, 'Clock out')]
      : [h(Button, { key: 'sb', size: 'large', loading: busy, onClick: () => act('startBreak', null, 'Break started.') }, 'Start break'), h(Button, { key: 'out', type: 'primary', danger: true, size: 'large', disabled: busy, onClick: clockOut }, 'Clock out')];

  return h('div', { className: 'bw-att' }, h('style', null, css),
    h('div', { className: 'bw-att-card', role: 'region', 'aria-label': 'My attendance' },
      h('div', { className: 'bw-att-top' },
        h('div', null, h('h4', { style: { marginBottom: 4 } }, 'My Attendance ', statusTag(d.status)),
          h('div', { className: 'bw-att-sub' }, `${fmt(tz, now(), { weekday: 'long', month: 'long', day: 'numeric' })} · ${fmt(tz, now(), { hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' })}`)),
        h('div', { style: { textAlign: 'right' } }, h('div', { className: 'bw-att-timer', 'aria-live': 'off' }, clock(worked)), h('div', { className: 'bw-att-sub' }, c ? 'worked this session' : 'worked today'))),
      d.status === 'incomplete' ? h(Alert, { type: 'warning', showIcon: true, style: { marginTop: 10 }, message: 'Your clock-out was missed. Clock out now, or request a correction with the time you finished.' }) : null,
      h('div', { className: 'bw-att-grid' },
        h('div', { className: 'bw-att-kpi' }, h('div', { className: 'v' }, shift ? `${tm(tz, shift.startTime)} – ${tm(tz, shift.endTime)}` : 'No shift'), h('div', { className: 'l' }, d.shifts.length > 1 ? `Today's shifts (${d.shifts.length})` : "Today's shift")),
        h('div', { className: 'bw-att-kpi' }, h('div', { className: 'v' }, last ? tm(tz, last.clockInAt) : '—'), h('div', { className: 'l' }, 'Clocked in')),
        h('div', { className: 'bw-att-kpi' }, h('div', { className: 'v' }, last && last.clockOutAt ? tm(tz, last.clockOutAt) : '—'), h('div', { className: 'l' }, 'Clocked out')),
        h('div', { className: 'bw-att-kpi' }, h('div', { className: 'v' }, hm(breakSec / 60)), h('div', { className: 'l' }, d.activeBreak ? 'On break now' : 'Breaks')),
        h('div', { className: 'bw-att-kpi' }, h('div', { className: 'v' }, last && last.indicators.late ? h(Tag, { color: 'orange' }, `Late ${last.lateMinutes}m`) : last && last.indicators.unscheduled ? h(Tag, { color: 'purple' }, 'Unscheduled') : last ? h(Tag, { color: 'green' }, 'On time') : '—'), h('div', { className: 'l' }, 'Arrival'))),
      verifyError ? h(Alert, {
        type: 'error', showIcon: true, style: { marginTop: 12 }, role: 'alert',
        message: verifyError.message,
        description: h(Space, { wrap: true, style: { marginTop: 6 } },
          ['network', 'network_unconfigured', 'kiosk_unavailable'].includes(verifyError.code) ? null
            : h(Button, { type: 'primary', onClick: () => act(verifyError.action, verifyError.data, verifyError.okText) }, 'Scan again'),
          ['network', 'network_unconfigured'].includes(verifyError.code) ? h(Button, { onClick: () => act(verifyError.action, verifyError.data, verifyError.okText) }, 'Try again') : null,
          h(Button, { type: 'link', onClick: () => setCorrectOpen(true) }, "Can't verify? Request a correction"),
          h(Button, { type: 'text', onClick: () => setVerifyError(null) }, 'Dismiss')),
      }) : null,
      h('div', { className: 'bw-att-actions' }, actions),
      verifyHint ? h('div', { className: 'bw-att-sub', style: { marginTop: 8 } }, verifyHint) : null,
      d.sessions.length ? h('div', { style: { marginTop: 14 } }, h(Typography.Text, { strong: true }, "Today's activity"),
        d.sessions.map((s) => h('div', { key: s.id, className: 'bw-att-row' },
          h('div', { style: { minWidth: 120, fontWeight: 600 } }, `${tm(tz, s.clockInAt)} – ${s.clockOutAt ? tm(tz, s.clockOutAt) : 'now'}`),
          h('div', { style: { flex: 1, minWidth: 0 } }, h(Space, { size: 2, wrap: true }, statusTag(s.status), indicatorTags(s.indicators)),
            s.breaks.length ? h('div', { className: 'bw-att-sub' }, 'Breaks: ', s.breaks.map((b) => `${tm(tz, b.startedAt)}–${b.endedAt ? tm(tz, b.endedAt) : 'now'}`).join(', ')) : null)))) : null),
    h(History, { tz, refreshKey }),
    h(CorrectionModal, { open: correctOpen, session: d.current || null, tz, onClose: () => setCorrectOpen(false), onDone: () => { setCorrectOpen(false); setVerifyError(null); setRefreshKey((k) => k + 1); } }));
}

ctx.render(h(MyAttendance));
