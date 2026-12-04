// BW-REVIEWS reminders-panel v1 – Customer Reviews page: automated review reminders (status, history, retry, settings).
//
// Runs in NocoBase's JS block runtime. Everything comes from the @salon/plugin-customer-reviews resource
// customerReviewAdmin and is enforced on the server:
//   - listReminders / reminderSettings: Admin, Manager (pm.customer-reviews) and Receptionist (invitations subset);
//   - retryReminder: Admin, Manager; Receptionist only when an Admin allows it in the settings;
//   - sendReminderNow: Admin, Manager (still at most two reminders per invitation);
//   - updateReminderSettings: Admin only.
// No review links or tokens ever reach this page. A notification link (?reviewInvitation=<id>) opens that invitation.

const { React } = ctx.libs;
const { Alert, Button, Descriptions, InputNumber, Modal, Select, Space, Switch, Table, Tag, Tooltip, Typography, message } = ctx.libs.antd;
const { useCallback, useEffect, useState } = React;
const h = React.createElement;

const fmt = (v) => {
  if (!v) return '';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};
const errText = (e) => e?.response?.data?.errors?.[0]?.message || e?.message || 'Request failed.';
const unwrap = (res) => {
  // A {rows, count} result arrives as data = rows, meta = the rest; a plain object arrives as data.
  const body = res?.data || {};
  return Array.isArray(body.data) ? { rows: body.data, meta: body.meta || {} } : { rows: body.data?.rows || [], meta: body.data || {} };
};
const STATUS = {
  scheduled: ['blue', 'Scheduled'],
  sending: ['processing', 'Sending'],
  sent: ['green', 'Sent'],
  failed: ['red', 'Failed'],
  cancelled: ['default', 'Stopped'],
  superseded: ['default', 'Skipped'],
};
const INVITE = { sent: ['green', 'Sent'], failed: ['red', 'Failed'], pending: ['blue', 'Pending'], skipped: ['default', 'Not sent'] };
const tag = (map, key, extra) => {
  const [color, label] = map[key] || ['default', key || '—'];
  return h(Tag, { color, style: { marginInlineEnd: 0 } }, label + (extra ? ` · ${extra}` : ''));
};
const queryInvitation = () => {
  // The JS block sandbox has no window.location: NocoBase exposes the query string as ctx.urlSearchParams.
  try {
    const value = ctx.urlSearchParams && ctx.urlSearchParams.reviewInvitation;
    return value ? String(Array.isArray(value) ? value[0] : value) : null;
  } catch (_) {
    return null;
  }
};

function ReminderCell({ r }) {
  if (!r) return h(Typography.Text, { type: 'secondary' }, 'Not scheduled');
  const when = r.status === 'sent' ? fmt(r.sentAt) : r.status === 'cancelled' || r.status === 'superseded' ? '' : fmt(r.scheduledAt);
  const title = r.status === 'cancelled' ? r.stopMessage : r.status === 'superseded' ? 'Sent the final reminder instead (both were due at once).' : r.lastError || '';
  const content = h('div', null, tag(STATUS, r.status, r.status === 'failed' ? `${r.attempts} attempt${r.attempts === 1 ? '' : 's'}` : ''), when ? h('div', { style: { fontSize: 12, color: '#8c8c8c', marginTop: 2 } }, when) : null);
  return title ? h(Tooltip, { title }, content) : content;
}

function SettingsModal({ open, settings, onClose, onSaved }) {
  const [draft, setDraft] = useState(settings);
  const [saving, setSaving] = useState(false);
  useEffect(() => setDraft(settings), [settings, open]);
  if (!settings) return null;
  const edit = settings.canEdit;
  const set = (k) => (v) => setDraft((d) => ({ ...d, [k]: v }));
  const save = async () => {
    setSaving(true);
    try {
      const { canEdit, canSendNow, canRetry, ...values } = draft;
      await ctx.api.request({ url: 'customerReviewAdmin:updateReminderSettings', method: 'post', data: values, skipNotify: true });
      message.success('Reminder settings saved.');
      onSaved();
    } catch (e) {
      message.error(errText(e));
    } finally {
      setSaving(false);
    }
  };
  const row = (label, control, help) =>
    h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'center', padding: '8px 0', borderBottom: '1px solid #f0f0f0' } },
      h('div', null, h('div', { style: { fontWeight: 500 } }, label), help ? h('div', { style: { fontSize: 12, color: '#8c8c8c' } }, help) : null),
      control);
  return h(
    Modal,
    { open, title: 'Review reminder settings', onCancel: onClose, onOk: edit ? save : onClose, okText: edit ? 'Save' : 'Close', cancelButtonProps: edit ? undefined : { style: { display: 'none' } }, confirmLoading: saving, destroyOnClose: true },
    edit ? null : h(Alert, { type: 'info', showIcon: true, style: { marginBottom: 8 }, message: 'Only an administrator can change these settings.' }),
    row('Send reminders', h(Switch, { checked: !!draft?.enabled, disabled: !edit, onChange: set('enabled'), 'aria-label': 'Send reminders' }), 'Off: nothing is scheduled or sent until it is turned on again.'),
    row('First reminder after (hours)', h(InputNumber, { min: 1, max: 155, value: draft?.firstReminderHours, disabled: !edit, onChange: set('firstReminderHours'), 'aria-label': 'First reminder after hours' }), 'Counted from the first successful invitation email. Default 48.'),
    row('Final reminder after (hours)', h(InputNumber, { min: 2, max: 156, value: draft?.finalReminderHours, disabled: !edit, onChange: set('finalReminderHours'), 'aria-label': 'Final reminder after hours' }), 'Default 120 (5 days). Links expire after 7 days.'),
    row('Automatic attempts per reminder', h(InputNumber, { min: 1, max: 10, value: draft?.maxAttempts, disabled: !edit, onChange: set('maxAttempts'), 'aria-label': 'Automatic attempts' }), 'After that a failed reminder waits for a manual retry.'),
    row('Wait between attempts (minutes)', h(InputNumber, { min: 5, max: 1440, value: draft?.retryDelayMinutes, disabled: !edit, onChange: set('retryDelayMinutes'), 'aria-label': 'Wait between attempts' })),
    row('Notify managers', h(Switch, { checked: !!draft?.notifyManagers, disabled: !edit, onChange: set('notifyManagers'), 'aria-label': 'Notify managers' }), 'Administrators always get an in-app notification when a reminder is sent.'),
    row('Receptionists may retry failed reminders', h(Switch, { checked: !!draft?.receptionistCanRetry, disabled: !edit, onChange: set('receptionistCanRetry'), 'aria-label': 'Receptionists may retry' })),
  );
}

function RemindersPanel() {
  const [focus, setFocus] = useState(queryInvitation);
  const [status, setStatus] = useState('all');
  const [page, setPage] = useState({ current: 1, pageSize: 10 });
  const [state, setState] = useState({ loading: true, rows: [], total: 0, error: null, forbidden: false });
  const [settings, setSettings] = useState(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [history, setHistory] = useState(null);
  const [busy, setBusy] = useState(null);

  const loadSettings = useCallback(async () => {
    try {
      const res = await ctx.api.request({ url: 'customerReviewAdmin:reminderSettings', method: 'post', skipNotify: true });
      setSettings(res?.data?.data || null);
    } catch (_) {
      setSettings(null);
    }
  }, []);
  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const res = await ctx.api.request({ url: 'customerReviewAdmin:listReminders', method: 'post', data: { page: page.current, pageSize: page.pageSize, status, invitationId: focus || undefined }, skipNotify: true });
      const { rows, meta } = unwrap(res);
      setState({ loading: false, rows, total: meta.count || 0, error: null, forbidden: false });
    } catch (e) {
      const code = e?.response?.status;
      setState({ loading: false, rows: [], total: 0, error: code === 403 || code === 401 ? null : errText(e), forbidden: code === 403 || code === 401 });
    }
  }, [page, status, focus]);
  useEffect(() => {
    loadSettings();
  }, [loadSettings]);
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    if (focus && state.rows.length === 1 && !history) setHistory(state.rows[0]);
  }, [focus, state.rows]);

  const act = async (key, url, data, ok) => {
    setBusy(key);
    try {
      const res = await ctx.api.request({ url, method: 'post', data, skipNotify: true });
      const out = res?.data?.data || {};
      if (out.status === 'sent') message.success(ok);
      else if (out.status === 'failed') message.error(`Not sent: ${out.message || 'the email server refused the message.'}`);
      else if (out.status === 'cancelled') message.warning(`Stopped: ${out.message || 'the reminder is no longer eligible.'}`);
      else message.info(out.message || 'Another send is in progress.');
      await load();
    } catch (e) {
      message.error(errText(e));
    } finally {
      setBusy(null);
    }
  };

  if (state.forbidden) return null; // Staff and Member: no reminder management
  const failedOf = (r) => [r.first, r.final].find((x) => x && x.status === 'failed');
  const columns = [
    { title: 'Customer', dataIndex: ['customer', 'name'] },
    { title: 'Appointment', dataIndex: 'appointment', render: (a) => (a && a.startTime ? fmt(a.startTime) : a && a.appointmentDate ? a.appointmentDate : 'Deleted') },
    { title: 'Technician', dataIndex: ['technician', 'name'] },
    { title: 'Review', dataIndex: 'review', render: (r) => (r ? h(Tag, { color: 'green' }, `Submitted · ${r.rating}★`) : h(Tag, null, 'Not yet')) },
    { title: 'Invitation', key: 'inv', render: (_, r) => h('div', null, tag(INVITE, r.invitation.deliveryStatus), h('div', { style: { fontSize: 12, color: '#8c8c8c', marginTop: 2 } }, r.invitation.sentAt ? fmt(r.invitation.sentAt) : r.invitation.state)) },
    { title: 'First reminder', key: 'first', render: (_, r) => h(ReminderCell, { r: r.first }) },
    { title: 'Final reminder', key: 'final', render: (_, r) => h(ReminderCell, { r: r.final }) },
    { title: 'Last reminder sent', dataIndex: 'lastReminderSentAt', render: (v) => fmt(v) || '—' },
    { title: 'Next reminder', dataIndex: 'nextReminderAt', render: (v) => fmt(v) || '—' },
    { title: 'Errors', dataIndex: 'errors', render: (v) => (v && v.length ? h(Tooltip, { title: v.join(' · ') }, h(Tag, { color: 'red' }, `${v.length} error${v.length > 1 ? 's' : ''}`)) : '—') },
    {
      title: 'Actions',
      key: 'actions',
      fixed: 'right',
      width: 170,
      render: (_, r) => {
        const failed = failedOf(r);
        return h(
          Space,
          { size: 4, wrap: true },
          h(Button, { size: 'small', onClick: () => setHistory(r) }, 'History'),
          failed && settings?.canRetry
            ? h(Button, { size: 'small', danger: true, loading: busy === `retry:${failed.id}`, onClick: () => act(`retry:${failed.id}`, 'customerReviewAdmin:retryReminder', { reminderId: failed.id }, 'Reminder sent.') }, 'Retry')
            : null,
          !failed && settings?.canSendNow && r.nextReminderAt
            ? h(Button, {
                size: 'small',
                loading: busy === `now:${r.invitationId}`,
                onClick: () =>
                  Modal.confirm({
                    title: 'Send the next reminder now?',
                    content: 'The customer gets the reminder email now instead of at its scheduled time. Each invitation gets at most two reminders.',
                    okText: 'Send now',
                    onOk: () => act(`now:${r.invitationId}`, 'customerReviewAdmin:sendReminderNow', { invitationId: r.invitationId }, 'Reminder sent.'),
                  }),
              }, 'Send now')
            : null,
        );
      },
    },
  ];

  const historyItems = (r) => [r.first, r.final].filter(Boolean);
  return h(
    'div',
    { style: { marginTop: 8 } },
    h(
      'div',
      { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 } },
      h(Typography.Title, { level: 5, style: { margin: 0 } }, 'Review reminders'),
      h(
        Space,
        { wrap: true },
        h(Select, { 'aria-label': 'Reminder status', style: { minWidth: 160 }, value: status, onChange: (v) => { setStatus(v); setPage((p) => ({ ...p, current: 1 })); }, options: [
          { label: 'All invitations', value: 'all' },
          { label: 'Reminder pending', value: 'pending' },
          { label: 'Reminder failed', value: 'failed' },
          { label: 'Reminder sent', value: 'sent' },
          { label: 'Reminders stopped', value: 'stopped' },
        ] }),
        h(Button, { onClick: load }, 'Refresh'),
        settings ? h(Button, { onClick: () => setSettingsOpen(true) }, 'Settings') : null,
      ),
    ),
    h(Typography.Paragraph, { type: 'secondary', style: { marginTop: 0 } },
      settings && !settings.enabled
        ? 'Reminders are turned off.'
        : `Customers who have not left a review get a first reminder ${settings ? settings.firstReminderHours : 48} hours and a final reminder ${settings ? Math.round(settings.finalReminderHours / 24 * 10) / 10 : 5} days after the invitation email was sent. Reminders stop when a review is submitted, the link is used, revoked or expires, or the customer opts out.`),
    focus
      ? h(Alert, { type: 'info', showIcon: true, style: { marginBottom: 8 }, message: 'Showing the invitation from your notification.', action: h(Button, { size: 'small', onClick: () => { setFocus(null); setHistory(null); } }, 'Show all') })
      : null,
    state.error ? h(Alert, { type: 'error', showIcon: true, style: { marginBottom: 8 }, message: state.error }) : null,
    h(Table, {
      rowKey: 'invitationId',
      size: 'small',
      loading: state.loading,
      dataSource: state.rows,
      columns,
      scroll: { x: 1300 },
      locale: { emptyText: 'No review invitations yet' },
      pagination: { current: page.current, pageSize: page.pageSize, total: state.total, showSizeChanger: true, onChange: (current, pageSize) => setPage({ current, pageSize }) },
    }),
    h(
      Modal,
      { open: !!history, title: history ? `Reminder history · ${history.customer.name} · ${history.technician.name}` : '', footer: null, onCancel: () => setHistory(null), width: 640, destroyOnClose: true },
      history
        ? h(
            'div',
            null,
            h(Descriptions, { size: 'small', column: 1, bordered: true, items: [
              { key: 'a', label: 'Appointment', children: history.appointment?.startTime ? fmt(history.appointment.startTime) : 'Deleted' },
              { key: 'r', label: 'Review', children: history.review ? `Submitted ${fmt(history.review.submittedAt)} · ${history.review.rating}★` : 'Not submitted' },
              { key: 'i', label: 'Invitation email', children: `${(INVITE[history.invitation.deliveryStatus] || [0, history.invitation.deliveryStatus])[1]}${history.invitation.sentAt ? ` · ${fmt(history.invitation.sentAt)}` : ''} · link ${history.invitation.state}, expires ${fmt(history.invitation.expiresAt)}` },
            ] }),
            h('div', { style: { marginTop: 12 } },
              historyItems(history).length
                ? historyItems(history).map((x) =>
                    h('div', { key: x.id, style: { border: '1px solid #f0f0f0', borderRadius: 8, padding: '8px 12px', marginBottom: 8 } },
                      h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8 } }, h('strong', null, x.reminderNumber === 1 ? 'First reminder' : 'Final reminder'), tag(STATUS, x.status)),
                      h('div', { style: { fontSize: 13, marginTop: 4, lineHeight: 1.7 } },
                        h('div', null, `Scheduled: ${fmt(x.scheduledAt)}`),
                        x.sentAt ? h('div', null, `Sent: ${fmt(x.sentAt)}${x.notified ? ' · managers notified' : ''}`) : null,
                        h('div', null, `Attempts: ${x.attempts || 0}${x.lastAttemptAt ? ` · last ${fmt(x.lastAttemptAt)}` : ''}${x.trigger ? ` (${x.trigger === 'schedule' ? 'automatic' : x.trigger})` : ''}`),
                        x.stopMessage ? h('div', null, `Stopped: ${x.stopMessage}`) : null,
                        x.lastError ? h('div', { style: { color: '#cf1322' } }, `Error: ${x.lastError}`) : null)))
                : h(Typography.Text, { type: 'secondary' }, 'No reminders: the invitation email was not sent successfully, so none are scheduled.')),
          )
        : null,
    ),
    h(SettingsModal, { open: settingsOpen, settings, onClose: () => setSettingsOpen(false), onSaved: () => { setSettingsOpen(false); loadSettings(); load(); } }),
  );
}

ctx.render(h(RemindersPanel));
