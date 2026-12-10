// @ts-nocheck -- ported 1:1 from the former JS block (untyped React.createElement code)
/**
 * Settings → Attendance Settings: on-site verification (kiosk QR codes and studio network).
 *
 * Shared by both clients (legacy settings page and /v client). Admin manages the settings, locations, approved
 * networks and kiosks; Manager sees everything read-only (no secrets are on this page: kiosk credentials and token
 * hashes never leave the server). The verification log lists every attempt and every configuration change. All
 * data comes from the attendanceSecurity API (@parlour/plugin-crm), which checks the role on the server for every
 * action. (Moved here from the "Attendance Settings" portal page, BW-ATTENDANCE-SETTINGS v1.)
 */
import { Alert, Button, Card, Descriptions, Empty, Input, InputNumber, Modal, Select, Space, Spin, Switch, Table, Tag, Typography, message } from 'antd';
import React, { useCallback, useEffect, useState } from 'react';

const h: any = React.createElement;
type Api = { request: (options: any) => Promise<any> };
// The app's API client (one per app), set by the page component before anything renders.
let currentApi: Api | null = null;

const call = async (action: string, data?: any): Promise<any> => {
  const res = await (currentApi as Api).request({ url: `attendanceSecurity:${action}`, method: 'post', data: data || {}, skipNotify: true });
  return res && res.data && res.data.data;
};
const errText = (e: any) => (e && e.response && e.response.data && e.response.data.errors && e.response.data.errors[0] && e.response.data.errors[0].message) || (e && e.message) || 'Something went wrong.';
const TZ = 'America/Chicago';
const when = (v: any) => (v ? new Intl.DateTimeFormat('en-US', { timeZone: TZ, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' }).format(new Date(v)) : '—');
const ACTIONS: Record<string, string> = { clock_in: 'Clock in', clock_out: 'Clock out', break_start: 'Start break', break_end: 'End break' };
const REASONS: Record<string, string> = {
  qr_missing: 'No QR code', qr_invalid: 'Invalid QR code', qr_expired: 'Expired QR code', qr_used: 'QR code reused', kiosk_unavailable: 'Kiosk unavailable',
  network: 'Not on studio network', network_unconfigured: 'No approved network', enroll_invalid: 'Bad enrollment code', enroll_expired: 'Expired enrollment code', kiosk_offline: 'Kiosk offline',
};
const KIOSK: Record<string, [string, string]> = { pending: ['gold', 'Waiting for enrollment'], active: ['green', 'Active'], disabled: ['default', 'Disabled'], revoked: ['red', 'Revoked'] };

const css = `
.bw-as{display:flex;flex-direction:column;gap:12px}
.bw-as .ant-card-head-title{white-space:normal}
.bw-as-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));gap:10px 18px}
.bw-as-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 0;border-bottom:1px solid rgba(0,0,0,.06);flex-wrap:wrap}
.bw-as-code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:28px;letter-spacing:4px;font-weight:700;text-align:center;padding:12px;border-radius:10px;background:rgba(0,0,0,.04)}
`;

function SettingsCard({ data, onChange }) {
  const [v, setV] = useState(data.settings);
  const [saving, setSaving] = useState(false);
  useEffect(() => setV(data.settings), [data.settings]);
  const edit = data.canEdit;
  const sw = (k, label, hint) => h('div', { className: 'bw-as-row', key: k },
    h('div', null, h('div', null, label), hint ? h(Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, hint) : null),
    h(Switch, { checked: !!v[k], disabled: !edit, onChange: (x) => setV(Object.assign({}, v, { [k]: x })), 'aria-label': label }));
  const num = (k, label, min, max, unit) => h('div', { className: 'bw-as-row', key: k }, h('div', null, label),
    h(Space, null, h(InputNumber, { min, max, value: v[k], disabled: !edit, onChange: (x) => setV(Object.assign({}, v, { [k]: x })), 'aria-label': label }), unit));
  const dirty = JSON.stringify(v) !== JSON.stringify(data.settings);
  const save = async () => {
    const turningOn = (v.qrEnabled && !data.settings.qrEnabled) || (v.networkEnabled && !data.settings.networkEnabled);
    const go = async () => {
      setSaving(true);
      try { onChange(await call('updateSettings', v)); message.success('Settings saved.'); }
      catch (e) { message.error(errText(e)); } finally { setSaving(false); }
    };
    if (!turningOn) return go();
    Modal.confirm({
      title: 'Turn on on-site verification?',
      content: 'From now on employees must pass the checks you switched on to clock in or out (and for breaks if required). Make sure the kiosk is running and the studio network is approved first.',
      okText: 'Turn on', onOk: go,
    });
  };
  return h(Card, { title: 'Verification', size: 'small', extra: edit ? h(Button, { type: 'primary', disabled: !dirty, loading: saving, onClick: save }, 'Save') : h(Tag, null, 'View only') },
    h('div', { className: 'bw-as-grid' },
      h('div', null,
        sw('qrEnabled', 'Rotating QR code', 'Employees scan the code on a registered studio kiosk.'),
        sw('networkEnabled', 'Studio network', "The employee's device must be on an approved studio network."),
        num('qrTtlSeconds', 'QR code valid for', 15, 120, 'seconds'),
        num('logRetentionDays', 'Keep verification logs', 7, 730, 'days'),
        num('failureAlertThreshold', 'Alert after failed attempts', 2, 20, 'in 10 min')),
      h('div', null,
        h(Typography.Text, { strong: true }, 'Required for'),
        sw('requireClockIn', 'Clock in'), sw('requireClockOut', 'Clock out'), sw('requireBreakStart', 'Start break'), sw('requireBreakEnd', 'End break'))));
}

function NetworkStatus({ data }) {
  return h(Card, { title: 'This device', size: 'small' },
    h(Descriptions, { size: 'small', column: 1 },
      h(Descriptions.Item, { label: 'Your IP as the server sees it' }, data.currentIp || 'Unknown', ' ', data.currentIpApproved ? h(Tag, { color: 'green' }, 'Approved network') : h(Tag, null, 'Not approved')),
      h(Descriptions.Item, { label: 'Trusted proxy configured' }, data.trustedProxiesConfigured ? 'Yes' : 'No (the server uses the direct connection address)')),
    data.warnings.map((w, i) => h(Alert, { key: i, type: 'warning', showIcon: true, style: { marginTop: 8 }, message: w })));
}

function Locations({ data, onChange }) {
  const edit = data.canEdit;
  const [form, setForm] = useState(null); // location being added / edited
  const [ip, setIp] = useState({});
  const run = async (action, values, ok) => {
    try { onChange(await call(action, values)); if (ok) message.success(ok); return true; } catch (e) { message.error(errText(e)); return false; }
  };
  const approveCurrent = (loc) => Modal.confirm({
    title: `Approve ${data.currentIp} for ${loc.name}?`,
    content: h('div', null,
      h('p', null, 'Do this only while you are connected to the studio Wi-Fi. Every device on this network will pass network verification.'),
      data.warnings.length ? h(Alert, { type: 'warning', showIcon: true, message: 'The server sees a private or local address. Check the trusted proxy setting before approving it in production.' }) : null),
    okText: 'Approve this network',
    onOk: () => run('addNetwork', { locationId: loc.id, useCurrent: true, label: 'Detected from Attendance Settings' }, 'Network approved.'),
  });
  return h(Card, { title: 'Locations and approved networks', size: 'small', extra: edit ? h(Button, { onClick: () => setForm({ name: '', address: '', timeZone: TZ, isActive: true }) }, 'Add location') : null },
    data.locations.length ? data.locations.map((loc) => h('div', { key: loc.id, style: { marginBottom: 14 } },
      h('div', { className: 'bw-as-row' },
        h('div', null, h(Typography.Text, { strong: true }, loc.name), ' ', loc.isActive ? null : h(Tag, null, 'Inactive'), h('div', null, h(Typography.Text, { type: 'secondary' }, [loc.address, loc.timeZone].filter(Boolean).join(' · ')))),
        edit ? h(Button, { size: 'small', onClick: () => setForm(Object.assign({}, loc)) }, 'Edit') : null),
      loc.approvedIps.length ? loc.approvedIps.map((e) => h('div', { key: e.value, className: 'bw-as-row', style: { paddingLeft: 12 } },
        h('div', null, h(Typography.Text, { code: true }, e.value), e.label ? ` ${e.label}` : '', h('div', null, h(Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, `Added ${when(e.addedAt)}${e.addedBy ? ` by ${e.addedBy}` : ''}`))),
        edit ? h(Button, { size: 'small', danger: true, onClick: () => Modal.confirm({ title: `Remove ${e.value}?`, content: 'Devices on this network will no longer pass network verification.', okText: 'Remove', okButtonProps: { danger: true }, onOk: () => run('removeNetwork', { locationId: loc.id, value: e.value }, 'Network removed.') }) }, 'Remove') : null))
        : h(Typography.Text, { type: 'secondary', style: { paddingLeft: 12 } }, 'No approved network yet.'),
      edit ? h(Space, { wrap: true, style: { marginTop: 8, paddingLeft: 12 } },
        h(Input, { placeholder: 'IP or CIDR, e.g. 203.0.113.7 or 2001:db8::/48', value: ip[loc.id] || '', onChange: (ev) => setIp(Object.assign({}, ip, { [loc.id]: ev.target.value })), style: { width: 300, maxWidth: '100%' }, 'aria-label': `Add network for ${loc.name}` }),
        h(Button, { disabled: !(ip[loc.id] || '').trim(), onClick: async () => { if (await run('addNetwork', { locationId: loc.id, value: ip[loc.id].trim() }, 'Network approved.')) setIp(Object.assign({}, ip, { [loc.id]: '' })); } }, 'Add'),
        data.currentIp ? h(Button, { onClick: () => approveCurrent(loc) }, 'Approve my current network') : null) : null))
      : h(Empty, { description: 'No locations yet' }),
    h(Modal, {
      open: !!form, title: form && form.id ? 'Edit location' : 'Add location', okText: 'Save', onCancel: () => setForm(null),
      onOk: async () => { if (await run('saveLocation', form, 'Location saved.')) setForm(null); },
    }, form ? h(Space, { direction: 'vertical', style: { width: '100%' } },
      h(Input, { placeholder: 'Name', value: form.name, onChange: (e) => setForm(Object.assign({}, form, { name: e.target.value })), 'aria-label': 'Location name' }),
      h(Input, { placeholder: 'Address', value: form.address, onChange: (e) => setForm(Object.assign({}, form, { address: e.target.value })), 'aria-label': 'Address' }),
      h(Input, { placeholder: 'Time zone (e.g. America/Chicago)', value: form.timeZone, onChange: (e) => setForm(Object.assign({}, form, { timeZone: e.target.value })), 'aria-label': 'Time zone' }),
      h(Space, null, h(Switch, { checked: form.isActive !== false, onChange: (x) => setForm(Object.assign({}, form, { isActive: x })), 'aria-label': 'Active' }), 'Active')) : null));
}

function Kiosks({ data, onChange }) {
  const edit = data.canEdit;
  const [adding, setAdding] = useState(null);
  const [code, setCode] = useState(null);
  const run = async (action, values, ok) => {
    try { const r = await call(action, values); if (ok) message.success(ok); return r; } catch (e) { message.error(errText(e)); return null; }
  };
  const reload = async () => onChange(await call('overview'));
  const enroll = async (values) => {
    const r = await run('createEnrollment', values);
    if (r) { setCode(r); setAdding(null); reload(); }
  };
  const status = (k, s, ok, confirm) => {
    const go = async () => { const r = await run('setKioskStatus', { kioskId: k.id, status: s }, ok); if (r) onChange(r); };
    if (!confirm) return go();
    Modal.confirm(Object.assign({ okButtonProps: { danger: true }, onOk: go }, confirm));
  };
  const columns = [
    { title: 'Kiosk', key: 'n', render: (_, k) => h('div', null, h(Typography.Text, { strong: true }, k.name), h('div', null, h(Typography.Text, { type: 'secondary' }, k.location || '—'))) },
    { title: 'Status', key: 's', render: (_, k) => h(Space, { size: 2, wrap: true }, h(Tag, { color: KIOSK[k.status][0] }, KIOSK[k.status][1]), k.status === 'active' ? h(Tag, { color: k.online ? 'green' : 'red' }, k.online ? 'Online' : 'Offline') : null) },
    { title: 'Last seen', key: 'l', render: (_, k) => h('div', null, when(k.lastSeenAt), k.lastSeenIpMasked ? h('div', null, h(Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, k.lastSeenIpMasked)) : null) },
    edit ? { title: '', key: 'a', render: (_, k) => h(Space, { wrap: true },
      k.status === 'active' ? h(Button, { size: 'small', onClick: () => status(k, 'disabled', 'Kiosk disabled.', { title: `Disable ${k.name}?`, content: 'It stops showing codes until you enable it again.', okText: 'Disable' }) }, 'Disable') : null,
      k.status === 'disabled' ? h(Button, { size: 'small', onClick: () => status(k, 'active', 'Kiosk enabled.') }, 'Enable') : null,
      h(Button, { size: 'small', onClick: () => Modal.confirm({ title: `New enrollment code for ${k.name}?`, content: 'The device currently registered as this kiosk stops working until the new code is entered.', okText: 'Create code', onOk: () => enroll({ kioskId: k.id }) }) }, k.status === 'pending' ? 'New code' : 'Re-enroll'),
      k.status !== 'revoked' ? h(Button, { size: 'small', danger: true, onClick: () => status(k, 'revoked', 'Kiosk revoked.', { title: `Revoke ${k.name}?`, content: 'The device loses its kiosk credential immediately and codes on its screen stop working. To use it again it must be enrolled with a new code.', okText: 'Revoke' }) }, 'Revoke') : null) } : null,
  ].filter(Boolean);
  return h(Card, { title: 'Kiosks', size: 'small', extra: edit ? h(Button, { type: 'primary', disabled: !data.locations.length, onClick: () => setAdding({ name: '', locationId: data.locations[0] && data.locations[0].id }) }, 'Add kiosk') : null },
    !data.locations.length ? h(Alert, { type: 'info', showIcon: true, message: 'Add a location first.' }) : null,
    h(Table, { size: 'small', rowKey: 'id', columns, dataSource: data.kiosks, pagination: false, scroll: { x: true }, locale: { emptyText: 'No kiosks yet' } }),
    h(Modal, { open: !!adding, title: 'Add kiosk', okText: 'Create enrollment code', onCancel: () => setAdding(null), onOk: () => enroll(adding) },
      adding ? h(Space, { direction: 'vertical', style: { width: '100%' } },
        h(Input, { placeholder: 'Kiosk name, e.g. Front desk tablet', value: adding.name, onChange: (e) => setAdding(Object.assign({}, adding, { name: e.target.value })), 'aria-label': 'Kiosk name' }),
        h(Select, { value: adding.locationId, onChange: (x) => setAdding(Object.assign({}, adding, { locationId: x })), options: data.locations.map((l) => ({ value: l.id, label: l.name })), style: { width: '100%' }, 'aria-label': 'Location' })) : null),
    h(Modal, { open: !!code, title: 'Enrollment code', footer: h(Button, { type: 'primary', onClick: () => setCode(null) }, 'Done'), onCancel: () => setCode(null) },
      code ? h('div', null,
        h('p', null, 'On the studio tablet, open ', h(Typography.Text, { code: true, copyable: true }, `${window.location.origin}${code.kioskPath}`), ' and enter this code:'),
        h('div', { className: 'bw-as-code', 'aria-label': 'Enrollment code' }, code.code),
        h('p', { style: { marginTop: 10 } }, `It works once and expires at ${when(code.expiresAt)}. It is shown only now; create a new one if it expires.`),
        h(Typography.Text, { type: 'secondary' }, 'The tablet does not need anyone to sign in. Keep the kiosk page open full-screen.')) : null));
}

function Logs() {
  const [f, setF] = useState({ page: 1, pageSize: 25, outcome: '', category: '', staffId: '', from: '', to: '' });
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    setLoading(true);
    try { setData(await call('logs', f)); } catch (e) { message.error(errText(e)); } finally { setLoading(false); }
  }, [f]);
  useEffect(() => { load(); }, [load]);
  const set = (k) => (v) => setF(Object.assign({}, f, { [k]: v, page: 1 }));
  const columns = [
    { title: 'Time', key: 't', render: (_, r) => when(r.at) },
    { title: 'Event', key: 'e', render: (_, r) => h('div', null, ACTIONS[r.action] || String(r.action || '').replace(/_/g, ' '), h('div', null, h(Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, r.category))) },
    { title: 'Result', key: 'o', render: (_, r) => h(Space, { size: 2, wrap: true }, h(Tag, { color: r.outcome === 'success' ? 'green' : 'red' }, r.outcome === 'success' ? 'Passed' : 'Failed'), r.reason ? h(Tag, null, REASONS[r.reason] || r.reason) : null) },
    { title: 'Employee / by', key: 'w', render: (_, r) => r.employee || r.actor || '—' },
    { title: 'Kiosk', key: 'k', render: (_, r) => [r.kiosk, r.location].filter(Boolean).join(' · ') || '—' },
    { title: 'Network', key: 'n', render: (_, r) => h('div', null, r.ipMasked || '—', r.networkApproved === true ? h(Tag, { color: 'green', style: { marginLeft: 4 } }, 'Approved') : r.networkApproved === false ? h(Tag, { color: 'red', style: { marginLeft: 4 } }, 'Not approved') : null) },
    { title: 'Details', key: 'd', render: (_, r) => (r.details ? h(Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, Object.entries(r.details).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join('; ')) : null) },
  ];
  return h(Card, { title: 'Verification log', size: 'small', extra: h(Button, { onClick: load }, 'Refresh') },
    h(Space, { wrap: true, style: { marginBottom: 10 } },
      h(Input, { type: 'date', value: f.from, onChange: (e) => set('from')(e.target.value), 'aria-label': 'From' }),
      h(Input, { type: 'date', value: f.to, onChange: (e) => set('to')(e.target.value), 'aria-label': 'To' }),
      h(Select, { value: f.outcome, onChange: set('outcome'), style: { width: 130 }, options: [{ value: '', label: 'All results' }, { value: 'success', label: 'Passed' }, { value: 'failure', label: 'Failed' }], 'aria-label': 'Result' }),
      h(Select, { value: f.category, onChange: set('category'), style: { width: 150 }, options: [{ value: '', label: 'All events' }, { value: 'attempt', label: 'Clock attempts' }, { value: 'kiosk', label: 'Kiosks' }, { value: 'network', label: 'Networks' }, { value: 'settings', label: 'Settings' }], 'aria-label': 'Event type' }),
      h(Select, { value: f.staffId, onChange: set('staffId'), style: { width: 180 }, showSearch: true, optionFilterProp: 'label', options: [{ value: '', label: 'All employees' }].concat(((data && data.staff) || []).map((s) => ({ value: s.id, label: s.name }))), 'aria-label': 'Employee' })),
    h(Table, {
      size: 'small', rowKey: 'id', columns, dataSource: data ? data.items : [], loading, scroll: { x: true },
      pagination: { current: f.page, pageSize: f.pageSize, total: data ? data.count : 0, showSizeChanger: true, showTotal: (t) => `${t} entries` },
      onChange: (p) => setF(Object.assign({}, f, { page: p.current, pageSize: p.pageSize })),
    }));
}

function AttendanceSettings() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { call('overview').then(setData).catch((e) => setError(errText(e))); }, []);
  if (error) return h('div', { className: 'bw-as' }, h('style', null, css), h(Alert, { type: 'info', showIcon: true, message: 'Attendance Settings', description: error }));
  if (!data) return h(Spin, null);
  return h('div', { className: 'bw-as' }, h('style', null, css),
    h(Typography.Paragraph, { type: 'secondary', style: { margin: 0 } }, 'On-site verification proves an employee is at the studio when they clock in or out: they scan the rotating QR code on the studio kiosk, and their phone must be on the studio network. Both checks are off until you turn them on.'),
    h(NetworkStatus, { data }),
    h(SettingsCard, { data, onChange: setData }),
    h(Locations, { data, onChange: setData }),
    h(Kiosks, { data, onChange: setData }),
    h(Logs, null));
}



export function AttendanceSettingsPage({ api }: { api: Api }) {
  currentApi = api;
  return h(AttendanceSettings);
}

export default AttendanceSettingsPage;
