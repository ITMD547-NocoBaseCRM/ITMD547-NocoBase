/* BW-ATTENDANCE:BEGIN staff-attendance-stats v1. Inserted by scripts/apply-attendance.js; do not edit inside the block. */
// Attendance section of Statistics → Staff Performance. Uses the BW-STATS helpers (h, hooks, theme, Card-free layout,
// Spin, Alert, Typography, Empty) and its filters: the selected range (inst = [from, to) instants) and the
// Technician selector (who). Data: attendance:stats (clock records vs. scheduled shifts). Staff get their own
// numbers only (enforced by the server). Separate from appointment statistics; no financial data.
function BwAttendanceStats({ inst, who, tz, reload }) {
  const { token } = theme.useToken();
  const [state, setState] = useState({ loading: true, error: null, data: null });
  const reqId = useRef(0);
  const zone = tz || 'America/Chicago';
  const ymd = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  const from = inst ? ymd(inst.from) : null;
  const to = inst ? ymd(inst.to - 1) : null;
  useEffect(() => {
    if (!from || !to) return;
    const id = ++reqId.current;
    setState((s) => Object.assign({}, s, { loading: true, error: null }));
    ctx.api.request({ url: 'attendance:stats', method: 'post', data: { from, to, staffId: who }, skipNotify: true }).then(
      (res) => { if (id === reqId.current) setState({ loading: false, error: null, data: res && res.data && res.data.data }); },
      (err) => {
        if (id !== reqId.current) return;
        const status = err && err.response && err.response.status;
        const msg = status === 403 ? 'Attendance statistics need a linked employee record.' : (err && err.response && err.response.data && err.response.data.errors && err.response.data.errors[0] && err.response.data.errors[0].message) || 'Could not load attendance statistics.';
        setState({ loading: false, error: msg, data: null });
      });
  }, [from, to, who, reload]);
  const hrs = (m) => (m == null ? '—' : (Math.round((m / 60) * 10) / 10).toLocaleString('en-US') + ' h');
  const pct = (v) => (v == null ? '—' : v + '%');
  const kpi = (v, l) => h('div', { key: l, style: { borderRadius: 8, padding: 10, background: token.colorFillQuaternary, minWidth: 0 } }, h('div', { style: { fontSize: 18, fontWeight: 600 } }, v), h('div', { style: { fontSize: 12, color: token.colorTextSecondary } }, l));
  const t = state.data && state.data.total;
  const rows = (state.data && state.data.perEmployee) || [];
  return h('div', { style: { background: token.colorBgContainer, border: '1px solid ' + token.colorBorderSecondary, borderRadius: 8, padding: 16, display: 'flex', flexDirection: 'column', gap: 12 } },
    h(Typography.Title, { level: 5, style: { margin: 0 } }, 'Attendance'),
    state.loading ? h(Spin, null) : state.error ? h(Alert, { type: 'info', showIcon: true, message: state.error }) : !t ? h(Empty, { image: Empty.PRESENTED_IMAGE_SIMPLE }) : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
      h('div', { style: { display: 'grid', gap: 8, gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 130px), 1fr))' } },
        kpi(t.scheduledShifts, 'Scheduled shifts'), kpi(t.attendedShifts, 'Attended shifts'), kpi(t.missedShifts, 'Missed shifts'),
        kpi(hrs(t.scheduledMinutes), 'Scheduled hours'), kpi(hrs(t.workedMinutes), 'Worked hours'), kpi(hrs(t.breakMinutes), 'Breaks'),
        kpi(t.lateArrivals, 'Late arrivals'), kpi(t.earlyDepartures, 'Early departures'), kpi(hrs(t.extraMinutes), 'Extra time'),
        kpi(pct(t.attendanceRate), 'Attendance rate'), kpi(pct(t.punctualityRate), 'Punctuality rate')),
      rows.length > 1 ? h('div', { style: { overflowX: 'auto' } }, h('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: 13, minWidth: 640 } },
        h('thead', null, h('tr', null, ['Technician', 'Scheduled', 'Attended', 'Missed', 'Worked', 'Late', 'Left early', 'Attendance', 'Punctuality'].map((c) => h('th', { key: c, style: { textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid ' + token.colorBorderSecondary, fontWeight: 600 } }, c)))),
        h('tbody', null, rows.map((r) => h('tr', { key: r.staffId }, [r.name, r.scheduledShifts, r.attendedShifts, r.missedShifts, hrs(r.workedMinutes), r.lateArrivals, r.earlyDepartures, pct(r.attendanceRate), pct(r.punctualityRate)].map((v, i) => h('td', { key: i, style: { padding: '6px 8px', borderBottom: '1px solid ' + token.colorBorderSecondary } }, v))))))) : null),
    h(Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, 'From clock-in records against scheduled shifts. Cancelled shifts and approved leave are not counted. A shift with several sessions counts once. Attendance rate = attended ÷ (attended + missed). Punctuality = attended shifts without a late arrival ÷ attended shifts. Extra time is worked time beyond the schedule, not payroll overtime.'));
}
/* BW-ATTENDANCE:END */
