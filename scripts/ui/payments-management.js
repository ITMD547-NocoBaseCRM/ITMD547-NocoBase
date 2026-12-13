// BW-PAYMENTS management-page v7 – "Payments overview" on the Payments page (Admin and Manager).
//
// Runs in NocoBase's JS block runtime. All data comes from paymentAdmin:report (Admin / Manager only, checked on the
// server), which computes every amount; refunds go through paymentAdmin:refund. Cards are shown only as brand and
// last four digits. Received money = paid rows; refunds are separate negative rows; net = received − refunded;
// pending and failed rows are listed but never counted as money. "Add payment" records money received outside
// Stripe through paymentAdmin:recordPayment (confirmed, once per submission, audited); payments are never edited.
// Disputes (paymentAdmin:disputes) are listed above the table; responding happens in the Stripe Dashboard.
// Payouts (paymentAdmin:payouts / syncPayouts): Stripe payouts arriving in the date range, matched to the CRM.

const { React } = ctx.libs;
const { Alert, Button, Checkbox, Dropdown, Empty, Input, Modal, Radio, Segmented, Select, Space, Spin, Table, Tag, Tooltip, Typography, message } = ctx.libs.antd;
const { useCallback, useEffect, useMemo, useRef, useState } = React;
const h = React.createElement;

const money = (c) => `${c < 0 ? '−' : ''}$${(Math.abs(Number(c || 0)) / 100).toFixed(2)}`;
const plain = (c) => (Number(c || 0) / 100).toFixed(2);
const fmt = (v) => {
  if (!v) return '';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};
const errText = (e) => e?.response?.data?.errors?.[0]?.message || e?.message || 'Request failed.';
const newKey = () => `mgmt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 12)}`;

const STATUS_TAG = { paid: ['green', 'Paid'], refunded: ['purple', 'Refund'], pending: ['gold', 'Pending'], failed: ['red', 'Failed'] };
const METHOD = { cash: 'Cash', onlineCard: 'Card (online)', card: 'Card', bankTransfer: 'Bank transfer', mobilePayment: 'Mobile payment', other: 'Other' };
const TYPE = { service: 'Service', deposit: 'Deposit', membership: 'Membership', package: 'Package', tip: 'Tip', refund: 'Refund', dispute: 'Dispute' };
const REFUND_TAG = { pending: ['gold', 'Refund pending'], succeeded: ['green', 'Refunded'], failed: ['red', 'Refund failed'], cancelled: ['default', 'Cancelled'] };

// ------------------------------------------------------------------ dates (the device's local days)
const sod = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const parseYmd = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
};
function presetRange(key, now = new Date()) {
  const today = sod(now);
  if (key === 'today') return [today, addDays(today, 1)];
  if (key === 'week') {
    const monday = addDays(today, -((today.getDay() + 6) % 7));
    return [monday, addDays(monday, 7)];
  }
  if (key === 'month') return [new Date(today.getFullYear(), today.getMonth(), 1), new Date(today.getFullYear(), today.getMonth() + 1, 1)];
  if (key === 'lastMonth') return [new Date(today.getFullYear(), today.getMonth() - 1, 1), new Date(today.getFullYear(), today.getMonth(), 1)];
  if (key === 'last3') return [new Date(today.getFullYear(), today.getMonth() - 2, 1), addDays(today, 1)];
  if (key === 'year') return [new Date(today.getFullYear(), 0, 1), addDays(today, 1)];
  return [addDays(today, -29), addDays(today, 1)]; // last 30 days
}
const PRESETS = [
  { value: 'today', label: 'Today' },
  { value: 'week', label: 'This week' },
  { value: 'month', label: 'This month' },
  { value: 'lastMonth', label: 'Last month' },
  { value: 'last30', label: 'Last 30 days' },
  { value: 'last3', label: 'Last 3 months' },
  { value: 'year', label: 'This year' },
  { value: 'custom', label: 'Custom dates' },
];

// ------------------------------------------------------------------ visible columns (remembered per browser)
const COLUMN_PREFS_KEY = 'bw.payments.overview.columns.v1';
const COLUMN_CHOICES = [
  { key: 'paidAt', label: 'Date' },
  { key: 'customer', label: 'Customer', always: true },
  { key: 'amount', label: 'Amount', always: true },
  { key: 'status', label: 'Status' },
  { key: 'method', label: 'Method' },
  { key: 'provider', label: 'Provider' },
  { key: 'reference', label: 'Reference' },
  { key: 'actions', label: 'Receipt & refund' },
];
const readHidden = () => {
  try {
    const v = JSON.parse(window.localStorage.getItem(COLUMN_PREFS_KEY) || '[]');
    return Array.isArray(v) ? v.filter((k) => COLUMN_CHOICES.some((c) => c.key === k && !c.always)) : [];
  } catch (e) {
    return [];
  }
};
const writeHidden = (hidden) => {
  try {
    window.localStorage.setItem(COLUMN_PREFS_KEY, JSON.stringify(hidden));
  } catch (e) {
    /* storage blocked: the choice lasts until the page is reloaded */
  }
};

function ColumnsMenu({ hidden, onChange }) {
  const [open, setOpen] = useState(false);
  const toggle = (key, visible) => onChange(visible ? hidden.filter((k) => k !== key) : [...hidden, key]);
  const panel = h(
    'div',
    { role: 'group', 'aria-label': 'Visible columns', style: { background: '#fff', padding: '8px 12px', borderRadius: 8, boxShadow: '0 6px 16px rgba(0,0,0,0.12)', minWidth: 200 } },
    COLUMN_CHOICES.map((c) =>
      h(
        'div',
        { key: c.key, style: { padding: '3px 0' } },
        h(Checkbox, { checked: c.always || !hidden.includes(c.key), disabled: !!c.always, onChange: (e) => toggle(c.key, e.target.checked) }, c.always ? `${c.label} (always)` : c.label),
      ),
    ),
    hidden.length ? h(Button, { type: 'link', size: 'small', style: { padding: 0, marginTop: 4 }, onClick: () => onChange([]) }, 'Show all columns') : null,
  );
  return h(
    Dropdown,
    { open, onOpenChange: setOpen, trigger: ['click'], dropdownRender: () => panel, placement: 'bottomRight' },
    h(Button, { 'aria-haspopup': 'true', 'aria-expanded': open }, hidden.length ? `Columns (${COLUMN_CHOICES.length - hidden.length}/${COLUMN_CHOICES.length})` : 'Columns'),
  );
}

// ------------------------------------------------------------------ CSV
// Text cells that start with = + - @ (or a tab / carriage return) are prefixed with ' so spreadsheet apps don't run
// them as formulas; amounts are written as plain numbers.
const csvText = (v) => {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
function toCsv(rows) {
  const head = ['Date', 'Customer', 'Amount', 'Status', 'Type', 'Method', 'Provider', 'Card', 'Reference', 'Stripe fee', 'Appointment ID', 'Payment ID', 'Refund of payment', 'Notes'];
  const lines = [head.join(',')];
  for (const r of rows) {
    lines.push([
      csvText(r.paidAt ? new Date(r.paidAt).toISOString() : ''),
      csvText(r.customerName),
      plain(r.amountCents),
      csvText(r.status),
      csvText(TYPE[r.type] || r.type || ''),
      csvText(METHOD[r.method] || r.method || ''),
      csvText(r.provider === 'stripe' ? 'Stripe' : 'Recorded manually'),
      csvText(r.card || ''),
      csvText(r.reference || ''),
      r.feeCents === null || r.feeCents === undefined ? '' : plain(r.feeCents),
      csvText(r.appointmentId || ''),
      csvText(r.id),
      csvText(r.refundOfPaymentId || ''),
      csvText(r.notes || ''),
    ].join(','));
  }
  return '﻿' + lines.join('\r\n');
}

// ------------------------------------------------------------------ refund dialog (same rules as the appointment panel)
function RefundDialog({ row, onClose, onDone }) {
  const open = !!row;
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [stillOwed, setStillOwed] = useState(null);
  const [key, setKey] = useState(newKey());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const viaStripe = row?.provider === 'stripe';

  useEffect(() => {
    if (!open) return;
    setAmount(plain(row.refundableCents));
    setReason('');
    setConfirmed(false);
    setStillOwed(null);
    setError(null);
    setKey(newKey());
  }, [open, row?.id]);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const data = { paymentId: row.id, amount: amount.trim(), reason: reason.trim(), stillOwed, idempotencyKey: key };
      if (!viaStripe) data.confirmedManual = confirmed;
      const res = await ctx.api.request({ url: 'paymentAdmin:refund', method: 'post', data, skipNotify: true });
      const out = res?.data?.data || {};
      if (out.status === 'pending') message.info('Refund sent to Stripe. It is recorded once Stripe confirms it.');
      else if (out.status === 'failed') message.error('The refund failed. Nothing was returned to the customer.');
      else message.success(out.duplicate ? 'This refund was already recorded.' : 'Refund recorded.');
      onDone();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return h(
    Modal,
    {
      open,
      title: viaStripe ? 'Refund to the customer’s card (Stripe)' : 'Record a refund',
      onCancel: busy ? undefined : onClose,
      destroyOnClose: true,
      footer: [
        h(Button, { key: 'c', onClick: onClose, disabled: busy }, 'Cancel'),
        h(Button, { key: 'ok', type: 'primary', danger: true, loading: busy, disabled: !amount.trim() || !reason.trim() || stillOwed === null || (!viaStripe && !confirmed), onClick: submit }, viaStripe ? 'Refund through Stripe' : 'Record refund'),
      ],
    },
    row
      ? h(
          Space,
          { direction: 'vertical', style: { width: '100%' } },
          h(Typography.Text, null, `${row.customerName || 'Customer'} · ${money(row.amountCents)} · ${METHOD[row.method] || row.method || ''}${row.card ? ` · ${row.card}` : ''} · ${fmt(row.paidAt)}`),
          h(Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, `At most ${money(row.refundableCents)} can still be refunded on this payment.`),
          h('label', null, h(Typography.Text, null, 'Refund amount'), h(Input, { prefix: '$', value: amount, inputMode: 'decimal', 'aria-label': 'Refund amount', onChange: (e) => setAmount(e.target.value) })),
          h('label', null, h(Typography.Text, null, 'Reason (required)'), h(Input.TextArea, { value: reason, maxLength: 500, autoSize: { minRows: 2, maxRows: 4 }, 'aria-label': 'Refund reason', onChange: (e) => setReason(e.target.value) })),
          h(
            'div',
            { role: 'group', 'aria-label': 'Does the customer still owe this amount?' },
            h(Typography.Text, null, 'Does the customer still owe this amount?'),
            h(
              Radio.Group,
              { value: stillOwed, onChange: (e) => setStillOwed(e.target.value), style: { display: 'flex', flexDirection: 'column', marginTop: 4 } },
              h(Radio, { value: false }, 'No – lower what this appointment costs (goodwill, discount)'),
              h(Radio, { value: true }, 'Yes – show it as outstanding again (e.g. charged by mistake)'),
            ),
          ),
          viaStripe
            ? h(Alert, { type: 'info', showIcon: true, message: 'The money goes back to the card used. Stripe does not return its processing fee.' })
            : h(Checkbox, { checked: confirmed, onChange: (e) => setConfirmed(e.target.checked) }, 'I have returned this money to the customer.'),
          error ? h(Alert, { type: 'error', showIcon: true, message: error }) : null,
        )
      : null,
  );
}

// ------------------------------------------------------------------ page
// "Add payment": money received outside Stripe. The server checks the role, the customer/appointment link and the
// balance, and records it once per dialog (idempotency key).
const TYPE_CHOICES = [
  { value: 'service', label: 'Service' },
  { value: 'deposit', label: 'Deposit' },
  { value: 'tip', label: 'Tip' },
  { value: 'other', label: 'Other' },
];
const localNow = () => {
  const d = new Date();
  d.setSeconds(0, 0);
  return `${ymd(d)}T${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
function AddPaymentDialog({ onClose, onDone }) {
  const [key] = useState(newKey);
  const [customers, setCustomers] = useState([]);
  const [searching, setSearching] = useState(false);
  const [customer, setCustomer] = useState(undefined);
  const [appointments, setAppointments] = useState([]);
  const [loadingAppts, setLoadingAppts] = useState(false);
  const [cashEnabled, setCashEnabled] = useState(true);
  const [form, setForm] = useState({ type: 'service', appointmentId: undefined, amount: '', method: undefined, paidAt: localNow(), reference: '', notes: '' });
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const timer = useRef(null);
  const set = (k) => (v) => setForm((f) => ({ ...f, [k]: v && v.target ? v.target.value : v }));

  const search = (text) => {
    clearTimeout(timer.current);
    if (String(text || '').trim().length < 2) return setCustomers([]);
    timer.current = setTimeout(async () => {
      setSearching(true);
      try {
        const res = await ctx.api.request({ url: 'paymentAdmin:recordPaymentOptions', method: 'post', data: { search: text } });
        setCustomers(res?.data?.data?.customers || []);
        setCashEnabled(res?.data?.data?.cashEnabled !== false);
      } catch (e) {
        setError(errText(e));
      } finally {
        setSearching(false);
      }
    }, 300);
  };
  useEffect(() => {
    setAppointments([]);
    setForm((f) => ({ ...f, appointmentId: undefined }));
    if (!customer) return;
    setLoadingAppts(true);
    ctx.api
      .request({ url: 'paymentAdmin:recordPaymentOptions', method: 'post', data: { customerId: customer } })
      .then((res) => setAppointments(res?.data?.data?.appointments || []))
      .catch((e) => setError(errText(e)))
      .finally(() => setLoadingAppts(false));
  }, [customer]);

  const needsAppointment = form.type === 'service' || form.type === 'deposit';
  const showAppointment = form.type !== 'other';
  const chosen = appointments.find((a) => a.id === form.appointmentId);
  const apptLabel = (a) => {
    const due = a.outstandingCents == null ? '' : a.outstandingCents > 0 ? ` · ${money(a.outstandingCents)} due` : ' · paid';
    return `${fmt(a.startTime)}${a.status === 'cancelled' ? ' · cancelled' : ''}${due}`;
  };
  const missing = !customer ? 'Choose the customer.' : needsAppointment && !form.appointmentId ? 'Choose the appointment.' : !form.amount ? 'Enter the amount.' : !form.method ? 'Choose how they paid.' : form.method === 'other' && !form.reference.trim() ? 'Enter a reference.' : '';

  const submit = async () => {
    setSaving(true);
    setError('');
    try {
      const paidAt = form.paidAt ? new Date(form.paidAt).toISOString() : undefined;
      const res = await ctx.api.request({
        url: 'paymentAdmin:recordPayment',
        method: 'post',
        data: {
          customerId: customer,
          appointmentId: showAppointment ? form.appointmentId || null : null,
          type: form.type,
          method: form.method,
          amount: form.amount,
          paidAt,
          reference: form.reference,
          notes: form.notes,
          confirmed: true,
          idempotencyKey: key,
        },
      });
      message.success(res?.data?.data?.duplicate ? 'This payment was already recorded.' : 'Payment added.');
      onDone();
    } catch (e) {
      setError(errText(e));
      setSaving(false);
    }
  };

  const label = (text, node, hint) => h('label', { style: { display: 'block', marginBottom: 12 } }, h('div', { style: { marginBottom: 4 } }, text), node, hint ? h(Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, hint) : null);
  return h(
    Modal,
    {
      open: true,
      title: 'Add payment',
      okText: 'Add payment',
      onCancel: onClose,
      onOk: submit,
      confirmLoading: saving,
      okButtonProps: { disabled: !!missing || !confirmed },
      destroyOnClose: true,
    },
    h(Typography.Paragraph, { type: 'secondary' }, 'For money received outside Stripe. Online card payments are recorded automatically. To give money back, use Refund on the payment.'),
    error ? h(Alert, { type: 'error', showIcon: true, message: error, style: { marginBottom: 12 } }) : null,
    label(
      'Customer',
      h(Select, {
        showSearch: true,
        value: customer,
        placeholder: 'Type a name, email or phone',
        filterOption: false,
        onSearch: search,
        onChange: setCustomer,
        notFoundContent: searching ? h(Spin, { size: 'small' }) : null,
        options: customers.map((c) => ({ value: c.id, label: c.contact ? `${c.name} · ${c.contact}` : c.name })),
        style: { width: '100%' },
        'aria-label': 'Customer',
      }),
    ),
    label('What is it for', h(Radio.Group, { value: form.type, onChange: set('type'), options: TYPE_CHOICES, optionType: 'button', 'aria-label': 'What the payment is for' })),
    showAppointment
      ? label(
          needsAppointment ? 'Appointment' : 'Appointment (optional)',
          h(Select, {
            value: form.appointmentId,
            allowClear: !needsAppointment,
            disabled: !customer,
            loading: loadingAppts,
            placeholder: !customer ? 'Choose the customer first' : loadingAppts ? 'Loading appointments…' : appointments.length ? 'Choose an appointment' : 'No appointments',
            onChange: (v) => {
              const a = appointments.find((x) => x.id === v);
              setForm((f) => ({ ...f, appointmentId: v, amount: f.amount || (form.type !== 'tip' && a && a.outstandingCents > 0 ? plain(a.outstandingCents) : f.amount) }));
            },
            options: appointments.map((a) => ({ value: a.id, label: apptLabel(a), disabled: a.status === 'cancelled' && form.type !== 'tip' })),
            style: { width: '100%' },
            'aria-label': 'Appointment',
          }),
          form.type === 'tip' ? 'A tip does not count toward the appointment balance.' : chosen && chosen.outstandingCents != null ? `Still due: ${money(chosen.outstandingCents)}` : null,
        )
      : null,
    h(
      'div',
      { style: { display: 'flex', gap: 12, flexWrap: 'wrap' } },
      h('div', { style: { flex: '1 1 140px' } }, label('Amount', h(Input, { prefix: '$', inputMode: 'decimal', value: form.amount, onChange: set('amount'), placeholder: '0.00', 'aria-label': 'Amount' }))),
      h(
        'div',
        { style: { flex: '1 1 180px' } },
        label(
          'Paid with',
          h(Select, {
            value: form.method,
            placeholder: 'Choose',
            onChange: set('method'),
            options: [
              { value: 'cash', label: cashEnabled ? 'Cash' : 'Cash (switched off)', disabled: !cashEnabled },
              { value: 'card', label: 'Card at the desk' },
              { value: 'bankTransfer', label: 'Bank transfer' },
              { value: 'mobilePayment', label: 'Mobile payment' },
              { value: 'other', label: 'Other' },
            ],
            style: { width: '100%' },
            'aria-label': 'Paid with',
          }),
        ),
      ),
    ),
    label('Date and time received', h(Input, { type: 'datetime-local', value: form.paidAt, max: localNow(), onChange: set('paidAt'), 'aria-label': 'Date and time received' })),
    label(form.method === 'other' ? 'Reference' : 'Reference (optional)', h(Input, { value: form.reference, maxLength: 120, onChange: set('reference'), placeholder: 'e.g. terminal receipt or transfer number', 'aria-label': 'Reference' })),
    label('Notes (optional)', h(Input.TextArea, { value: form.notes, maxLength: 500, rows: 2, onChange: set('notes'), 'aria-label': 'Notes' })),
    h(Checkbox, { checked: confirmed, onChange: (e) => setConfirmed(e.target.checked) }, form.amount ? `I confirm ${money(Math.round(Number(form.amount) * 100) || 0)} was received.` : 'I confirm the money was received.'),
    missing ? h('div', null, h(Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, missing)) : null,
  );
}

// Card disputes from Stripe: open ones first with their response deadline; a lost one is already on the list below as
// money returned. Evidence is submitted in the Stripe Dashboard (never customer health information).
const DISPUTE_TAG = { needs_response: 'red', warning_needs_response: 'red', under_review: 'gold', warning_under_review: 'gold', won: 'green', lost: 'default', warning_closed: 'default', prevented: 'green' };
const shortDay = (v) => (v ? new Date(v).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '');
function DisputesSection({ data }) {
  const [open, setOpen] = useState(false);
  if (!data || !data.items || !data.items.length) return null;
  const urgent = data.items.filter((d) => d.needsResponse);
  const first = urgent[0];
  const columns = [
    { title: 'Opened', dataIndex: 'openedAt', key: 'openedAt', width: 120, render: (v) => shortDay(v) },
    { title: 'Customer', dataIndex: 'customerName', key: 'customer', render: (v) => v || h(Typography.Text, { type: 'secondary' }, 'Unknown payment') },
    { title: 'Amount', dataIndex: 'amountCents', key: 'amount', align: 'right', width: 100, render: (v) => money(v) },
    { title: 'Reason', dataIndex: 'reasonLabel', key: 'reason' },
    { title: 'Status', dataIndex: 'statusLabel', key: 'status', render: (v, r) => h(Tag, { color: DISPUTE_TAG[r.status] || 'default' }, v) },
    {
      title: 'Respond by',
      key: 'due',
      render: (_, r) =>
        !r.open || !r.evidenceDueBy
          ? h(Typography.Text, { type: 'secondary' }, '—')
          : h(Typography.Text, { type: r.needsResponse && r.daysLeft !== null && r.daysLeft <= 3 ? 'danger' : undefined }, `${shortDay(r.evidenceDueBy)}${r.daysLeft !== null ? ` (${r.daysLeft <= 0 ? 'today' : `${r.daysLeft} day${r.daysLeft === 1 ? '' : 's'}`})` : ''}`),
    },
    {
      title: 'Result',
      key: 'result',
      render: (_, r) =>
        r.status === 'lost'
          ? `Returned ${money(r.amountCents)}${r.feeCents ? ` + ${money(r.feeCents)} fee` : ''}`
          : r.status === 'won'
            ? 'Kept'
            : h(Typography.Text, { type: 'secondary' }, '—'),
    },
    { title: '', key: 'stripe', width: 120, render: (_, r) => h('a', { href: r.stripeUrl, target: '_blank', rel: 'noopener noreferrer' }, r.needsResponse ? 'Respond in Stripe' : 'Open in Stripe') },
  ];
  return h(
    'section',
    { 'aria-label': 'Card disputes', style: { marginBottom: 16 } },
    first
      ? h(Alert, {
          type: 'error',
          showIcon: true,
          style: { marginBottom: 8 },
          message: `${urgent.length} card dispute${urgent.length === 1 ? ' needs' : 's need'} a response`,
          description: `${first.customerName || 'A customer'} disputed ${money(first.amountCents)} (${first.reasonLabel}). Respond in the Stripe Dashboard${first.evidenceDueBy ? ` by ${shortDay(first.evidenceDueBy)}` : ''}. Do not send customer health information as evidence.`,
          action: h(Space, { direction: 'vertical' }, h('a', { href: first.stripeUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Respond in Stripe'), h(Button, { size: 'small', type: 'link', style: { padding: 0 }, onClick: () => setOpen(true) }, 'See all disputes')),
        })
      : null,
    h(Button, { type: 'link', style: { paddingLeft: 0 }, 'aria-expanded': open, onClick: () => setOpen((v) => !v) }, `${open ? 'Hide' : 'Show'} disputes (${data.items.length}${data.open ? `, ${data.open} open` : ''})`),
    open ? h(Table, { size: 'small', rowKey: 'id', columns, dataSource: data.items, pagination: data.items.length > 10 ? { pageSize: 10 } : false, scroll: { x: 820 } }) : null,
  );
}

// Stripe payouts arriving in the chosen range. Each line inside is matched to a CRM payment, refund or dispute;
// unmatched ones "need a look" (money in Stripe that the CRM doesn't have). Read-only.
const PAYOUT_TAG = { paid: ['green', 'Paid'], in_transit: ['blue', 'On the way'], pending: ['gold', 'Pending'], failed: ['red', 'Failed'], canceled: ['default', 'Cancelled'] };
const KIND_LABEL = { payment: 'Payment', refund: 'Refund', dispute: 'Dispute', fee: 'Stripe fee', other: 'Other' };
function PayoutsSection({ range }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState(null);
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    if (!range) return;
    try {
      const res = await ctx.api.request({ url: 'paymentAdmin:payouts', method: 'post', data: range, skipNotify: true });
      setData(res?.data?.data || null);
      setError('');
    } catch (e) {
      const code = e?.response?.status;
      if (code === 401 || code === 403) setHidden(true);
      else setError(errText(e));
    }
  }, [range?.from, range?.to]);
  useEffect(() => {
    load();
  }, [load]);
  const sync = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await ctx.api.request({ url: 'paymentAdmin:syncPayouts', method: 'post', data: {}, skipNotify: true });
      message.success(`Checked ${res?.data?.data?.synced ?? 0} payouts with Stripe.`);
      await load();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  if (hidden) return null;
  const items = data?.items || [];
  const total = items.filter((p) => p.status !== 'failed' && p.status !== 'canceled').reduce((a, p) => a + p.amountCents, 0);
  const needLook = items.filter((p) => p.unmatchedCount > 0 || p.balanced === false || p.status === 'failed').length;
  const cents = (v) => (v === null || v === undefined ? h(Typography.Text, { type: 'secondary' }, '—') : money(v));
  const columns = [
    { title: 'Arrives', dataIndex: 'arrivalDate', key: 'arrival', width: 120, render: (v) => (v ? new Date(v).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '') },
    { title: 'To bank', dataIndex: 'amountCents', key: 'amount', align: 'right', render: (v) => h(Typography.Text, { strong: true }, money(v)) },
    { title: 'Status', dataIndex: 'status', key: 'status', render: (v, r) => { const t = PAYOUT_TAG[v] || ['default', v]; return h(Tooltip, { title: r.failureMessage || '' }, h(Tag, { color: t[0] }, t[1])); } },
    { title: 'Payments', dataIndex: 'paymentsCents', key: 'payments', align: 'right', render: cents },
    { title: 'Refunds', dataIndex: 'refundsCents', key: 'refunds', align: 'right', render: cents },
    { title: 'Disputes', dataIndex: 'disputesCents', key: 'disputes', align: 'right', render: cents },
    { title: 'Stripe fees', dataIndex: 'feesCents', key: 'fees', align: 'right', render: (v) => (v === null || v === undefined ? cents(v) : money(-v)) },
    {
      title: 'Check',
      key: 'check',
      render: (_, r) =>
        !r.itemized
          ? h(Typography.Text, { type: 'secondary' }, r.automatic ? 'Not read yet' : 'Manual payout (not itemized)')
          : r.balanced === false
            ? h(Tag, { color: 'red' }, "Lines don't add up")
            : r.unmatchedCount
              ? h(Tag, { color: 'gold' }, `${r.unmatchedCount} not in the CRM`)
              : h(Tag, { color: 'green' }, 'All matched'),
    },
    { title: '', key: 'stripe', width: 110, render: (_, r) => h('a', { href: r.stripeUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Open in Stripe') },
  ];
  const lineColumns = [
    { title: 'Date', dataIndex: 'occurredAt', key: 'date', width: 170, render: (v) => fmt(v) },
    { title: 'Line', dataIndex: 'kind', key: 'kind', render: (v, l) => KIND_LABEL[v] || l.type },
    { title: 'Customer', dataIndex: 'customerName', key: 'customer', render: (v, l) => v || (l.matched === false ? h(Typography.Text, { type: 'secondary' }, l.description || l.sourceId || '') : '') },
    { title: 'Amount', dataIndex: 'amountCents', key: 'amount', align: 'right', render: (v) => money(v) },
    { title: 'Fee', dataIndex: 'feeCents', key: 'fee', align: 'right', render: (v) => (v ? money(-v) : '') },
    { title: 'Net', dataIndex: 'netCents', key: 'net', align: 'right', render: (v) => money(v) },
    { title: 'In the CRM', dataIndex: 'matched', key: 'matched', render: (v) => (v === null ? '' : v ? h(Tag, { color: 'green' }, 'Matched') : h(Tooltip, { title: 'Stripe has this but the CRM has no matching record. Check it in the Stripe Dashboard.' }, h(Tag, { color: 'gold' }, 'Not found'))) },
  ];
  return h(
    'section',
    { 'aria-label': 'Stripe payouts', style: { marginBottom: 16 } },
    h(
      Space,
      { wrap: true, align: 'center' },
      h(Button, { type: 'link', style: { paddingLeft: 0 }, 'aria-expanded': open, onClick: () => setOpen((v) => !v) }, `${open ? 'Hide' : 'Show'} payouts to the bank (${items.length})`),
      items.length ? h(Typography.Text, { type: 'secondary' }, `${money(total)} in this range${needLook ? ` · ${needLook} need${needLook === 1 ? 's' : ''} a look` : ''}`) : null,
      open ? h(Button, { size: 'small', onClick: sync, loading: busy }, 'Sync with Stripe') : null,
    ),
    error ? h(Alert, { type: 'error', showIcon: true, message: error, style: { marginTop: 8 } }) : null,
    open
      ? items.length
        ? h(Table, {
            size: 'small',
            rowKey: 'id',
            columns,
            dataSource: items,
            pagination: items.length > 10 ? { pageSize: 10 } : false,
            scroll: { x: 900 },
            expandable: { rowExpandable: (r) => r.lines && r.lines.length > 0, expandedRowRender: (r) => h(Table, { size: 'small', rowKey: 'id', columns: lineColumns, dataSource: r.lines, pagination: r.lines.length > 20 ? { pageSize: 20 } : false }) },
          })
        : h(Typography.Paragraph, { type: 'secondary', style: { marginTop: 8 } }, 'No payouts arriving in this range. Use Sync with Stripe to check the last 90 days.')
      : null,
  );
}

function Card({ label, value, sub, tone }) {
  return h(
    'div',
    { style: { flex: '1 1 150px', minWidth: 150, padding: '12px 14px', border: '1px solid #f0f0f0', borderRadius: 8, background: '#fff' } },
    h('div', { style: { fontSize: 12, color: '#8c8c8c' } }, label),
    h('div', { style: { fontSize: 22, fontWeight: 600, color: tone || undefined, marginTop: 2 } }, value),
    sub ? h('div', { style: { fontSize: 12, color: '#8c8c8c' } }, sub) : null,
  );
}

function PaymentsOverview() {
  const initial = presetRange('month');
  const [preset, setPreset] = useState('month');
  const [customFrom, setCustomFrom] = useState(ymd(initial[0]));
  const [customTo, setCustomTo] = useState(ymd(addDays(initial[1], -1)));
  const [kind, setKind] = useState('');
  const [status, setStatus] = useState('');
  const [method, setMethod] = useState('');
  const [provider, setProvider] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [state, setState] = useState({ loading: true, data: null, error: null, denied: false });
  const [refundRow, setRefundRow] = useState(null);
  const [exporting, setExporting] = useState(false);
  const [hiddenColumns, setHiddenColumns] = useState(readHidden);
  const dlRef = useRef(null);
  const changeColumns = (next) => {
    setHiddenColumns(next);
    writeHidden(next);
  };

  useEffect(() => {
    const t = setTimeout(() => {
      setSearch(searchInput.trim());
      setPage(1);
    }, 350);
    return () => clearTimeout(t);
  }, [searchInput]);

  const range = useCallback(() => {
    if (preset !== 'custom') return presetRange(preset);
    const from = parseYmd(customFrom);
    const to = parseYmd(customTo);
    return from && to ? [from, addDays(to, 1)] : null;
  }, [preset, customFrom, customTo]);

  const query = useCallback(
    (extra = {}) => {
      const r = range();
      if (!r) return null;
      return { from: r[0].toISOString(), to: r[1].toISOString(), kind, status, method, provider, search, page, pageSize, ...extra };
    },
    [range, kind, status, method, provider, search, page, pageSize],
  );

  const [adding, setAdding] = useState(false);
  const payoutRange = useMemo(() => {
    const r = range();
    return r ? { from: r[0].toISOString(), to: r[1].toISOString() } : null;
  }, [range]);
  const [disputes, setDisputes] = useState(null);
  const load = useCallback(async () => {
    const data = query();
    if (!data) {
      setState((s) => ({ ...s, loading: false, error: 'Choose a start and an end date.' }));
      return;
    }
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const res = await ctx.api.request({ url: 'paymentAdmin:report', method: 'post', data, skipNotify: true });
      setState({ loading: false, data: res?.data?.data || null, error: null, denied: false });
      // Disputes are shown whatever the filters; a failure here never hides the payments.
      ctx.api
        .request({ url: 'paymentAdmin:disputes', method: 'post', data: {}, skipNotify: true })
        .then((r) => setDisputes(r?.data?.data || null))
        .catch(() => setDisputes(null));
    } catch (e) {
      const code = e?.response?.status;
      if (code === 401 || code === 403) setState({ loading: false, data: null, error: null, denied: true });
      else setState((s) => ({ ...s, loading: false, error: errText(e) }));
    }
  }, [query]);

  useEffect(() => {
    load();
  }, [load]);

  const exportCsv = async () => {
    const data = query({ page: 1, pageSize: 5000, exportAll: true });
    if (!data || exporting) return;
    setExporting(true);
    try {
      const res = await ctx.api.request({ url: 'paymentAdmin:report', method: 'post', data, skipNotify: true });
      const out = res?.data?.data || {};
      const rows = out.items || [];
      const r = range();
      const blob = new Blob([toCsv(rows)], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = dlRef.current;
      a.href = url;
      a.download = `payments-${ymd(r[0])}-to-${ymd(addDays(r[1], -1))}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      message.success(out.total > rows.length ? `Exported the first ${rows.length} of ${out.total} rows. Narrow the dates to export the rest.` : `Exported ${rows.length} rows.`);
    } catch (e) {
      message.error(`Export failed: ${errText(e)}`);
    } finally {
      setExporting(false);
    }
  };

  if (state.denied) return h(Alert, { type: 'warning', showIcon: true, message: 'Only Admin and Manager can see the payments overview.' });

  const d = state.data;
  const filterChanged = (setter) => (v) => {
    setter(v);
    setPage(1);
  };

  const anyFilter = !!(kind || status || method || provider || search);
  const clearFilters = () => {
    setKind('');
    setStatus('');
    setMethod('');
    setProvider('');
    setSearchInput('');
    setSearch('');
    setPage(1);
  };
  const resultText = d ? `${d.total} result${d.total === 1 ? '' : 's'}` : '';
  // Filters: search and every dropdown side by side.
  const toolbar = h(
    'div',
    { role: 'toolbar', 'aria-label': 'Payment filters', style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 16 } },
    h(Input.Search, {
      value: searchInput,
      allowClear: true,
      placeholder: 'Search by customer, email, phone, reference or card last 4',
      style: { flex: '1 1 280px', maxWidth: 400 },
      'aria-label': 'Search payments',
      onChange: (e) => setSearchInput(e.target.value),
    }),
    h(Select, { value: preset, options: PRESETS, style: { width: 150 }, 'aria-label': 'Date range', onChange: filterChanged(setPreset) }),
    preset === 'custom'
      ? h(
          Space.Compact,
          null,
          h(Input, { type: 'date', value: customFrom, 'aria-label': 'From date', style: { width: 145 }, onChange: (e) => filterChanged(setCustomFrom)(e.target.value) }),
          h(Input, { type: 'date', value: customTo, 'aria-label': 'To date', style: { width: 145 }, onChange: (e) => filterChanged(setCustomTo)(e.target.value) }),
        )
      : null,
    h(Select, { value: status, style: { width: 140 }, 'aria-label': 'Status', onChange: filterChanged(setStatus), options: [{ value: '', label: 'All statuses' }, { value: 'paid', label: 'Paid' }, { value: 'refunded', label: 'Refund' }, { value: 'pending', label: 'Pending' }, { value: 'failed', label: 'Failed' }] }),
    h(Select, { value: method, style: { width: 150 }, 'aria-label': 'Method', onChange: filterChanged(setMethod), options: [{ value: '', label: 'All methods' }, ...Object.entries(METHOD).map(([value, label]) => ({ value, label }))] }),
    h(Select, { value: provider, style: { width: 160 }, 'aria-label': 'Provider', onChange: filterChanged(setProvider), options: [{ value: '', label: 'All providers' }, { value: 'stripe', label: 'Stripe' }, { value: 'manual', label: 'Recorded manually' }] }),
    anyFilter ? h(Button, { type: 'link', onClick: clearFilters, style: { padding: '0 4px' } }, 'Clear filters') : null,
  );

  // Directly above the table: payments / refunds switch and count on the left, table actions on the right.
  const tableBar = h(
    'div',
    { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', margin: '4px 0 12px' } },
    h(Segmented, {
      value: kind,
      'aria-label': 'Payments or refunds',
      onChange: filterChanged(setKind),
      options: [{ value: '', label: 'All' }, { value: 'payments', label: 'Payments' }, { value: 'refunds', label: 'Refunds' }],
    }),
    resultText ? h(Typography.Text, { type: 'secondary', 'aria-live': 'polite', style: { marginLeft: 4 } }, resultText) : null,
    h('div', { style: { flex: '1 1 0' } }),
    h(
      Space,
      { size: 8 },
      h(ColumnsMenu, { hidden: hiddenColumns, onChange: changeColumns }),
      h(Button, { onClick: load, disabled: state.loading }, 'Refresh'),
      h(Button, { onClick: exportCsv, loading: exporting, disabled: !d || !d.total }, 'Export CSV'),
      d?.canRefund !== false ? h(Button, { type: 'primary', onClick: () => setAdding(true) }, 'Add payment') : null,
    ),
    h('a', { ref: dlRef, style: { display: 'none' }, 'aria-hidden': true }),
  );

  const t = d?.totals;
  const cards = t
    ? h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', gap: 10, marginBottom: 12 }, 'aria-label': 'Totals for the selected range' },
        h(Card, { label: 'Received', value: money(t.receivedCents), sub: `${t.payments} payment${t.payments === 1 ? '' : 's'}` }),
        h(Card, { label: 'Refunded', value: money(-t.refundedCents), sub: `${t.refunds} refund${t.refunds === 1 ? '' : 's'}`, tone: t.refundedCents ? '#722ed1' : undefined }),
        h(Card, { label: 'Net', value: money(t.netCents), tone: '#389e0d' }),
        h(Card, { label: 'Stripe fees', value: money(t.feesCents), sub: 'as reported by Stripe' }),
      )
    : null;

  const attention = d?.attention?.length
    ? h(Alert, {
        type: 'warning',
        showIcon: true,
        style: { marginBottom: 12 },
        message: `${d.attention.length} item${d.attention.length === 1 ? ' needs' : 's need'} attention`,
        description: h(
          'ul',
          { style: { margin: 0, paddingLeft: 18 } },
          d.attention.slice(0, 10).map((a) => h('li', { key: `${a.kind}-${a.id}` }, `${a.text} · ${money(a.amountCents)}${a.appointmentId ? ` · appointment #${a.appointmentId}` : ''}${a.at ? ` · ${fmt(a.at)}` : ''}`)),
        ),
      })
    : null;

  const allColumns = [
    { title: 'Date', dataIndex: 'paidAt', key: 'paidAt', width: 170, render: (v) => fmt(v) },
    { title: 'Customer', dataIndex: 'customerName', key: 'customer', render: (v) => v || h(Typography.Text, { type: 'secondary' }, '—') },
    {
      title: 'Amount',
      dataIndex: 'amountCents',
      key: 'amount',
      align: 'right',
      width: 110,
      // Older sample refunds are stored as positive 'paid' rows of type refund: show them as money returned.
      render: (v, r) => h(Typography.Text, { strong: r.status === 'paid' && r.type !== 'refund', type: r.status === 'pending' || r.status === 'failed' ? 'secondary' : undefined }, money(r.type === 'refund' ? -Math.abs(v) : v)),
    },
    {
      title: 'Status',
      dataIndex: 'status',
      key: 'status',
      width: 110,
      render: (v, r) => {
        const tg = (r.type === 'refund' ? STATUS_TAG.refunded : STATUS_TAG[v]) || ['default', v];
        return h(
          Space,
          { size: 2, wrap: true },
          h(Tag, { color: tg[0] }, tg[1]),
          r.type && r.type !== 'refund' && r.type !== 'service' ? h(Tag, null, TYPE[r.type] || r.type) : null,
          // Disputed payments can't be refunded here (open: resolve it in Stripe; lost: already returned).
          r.dispute ? h(Tag, { color: DISPUTE_TAG[r.dispute.status] || 'default', title: r.dispute.blocksRefund ? 'Card dispute: refunds are not possible while it is open or after it was lost' : 'Card dispute' }, `Disputed: ${r.dispute.label}`) : null,
        );
      },
    },
    {
      title: 'Method',
      key: 'method',
      render: (_, r) => h('div', null, h('div', null, METHOD[r.method] || r.method || '—'), r.card ? h(Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, r.card) : null),
    },
    { title: 'Provider', dataIndex: 'provider', key: 'provider', width: 100, render: (v) => (v === 'stripe' ? 'Stripe' : 'Manual') },
    { title: 'Reference', dataIndex: 'reference', key: 'reference', render: (v) => v || '' },
    {
      title: '',
      key: 'actions',
      width: 150,
      render: (_, r) =>
        h(
          Space,
          { size: 4 },
          r.receiptUrl ? h('a', { href: r.receiptUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Receipt') : null,
          d?.canRefund && r.refundableCents > 0 ? h(Button, { size: 'small', type: 'link', danger: true, onClick: () => setRefundRow(r) }, 'Refund') : null,
        ),
    },
  ];

  const columns = allColumns.filter((c) => !hiddenColumns.includes(c.key));

  const expanded = (r) =>
    h(
      'div',
      { style: { fontSize: 13 } },
      h('div', null, `Payment #${r.id}${r.appointmentId ? ` · appointment #${r.appointmentId}` : ''}${r.refundOfPaymentId ? ` · refund of payment #${r.refundOfPaymentId}` : ''}`),
      r.feeCents !== null && r.feeCents !== undefined ? h('div', null, `Stripe fee: ${money(r.feeCents)}`) : null,
      r.notes ? h('div', { style: { whiteSpace: 'pre-wrap' } }, `Notes: ${r.notes}`) : null,
      r.refunds && r.refunds.length
        ? h(
            'ul',
            { style: { margin: '4px 0 0', paddingLeft: 18 } },
            r.refunds.map((x) => {
              const tg = REFUND_TAG[x.status] || ['default', x.status];
              return h('li', { key: x.id }, h(Tag, { color: tg[0] }, tg[1]), `${money(x.amountCents)} · ${x.reason || ''} · ${x.stillOwed ? 'still owed' : 'lowered the price'} · ${fmt(x.at)}`);
            }),
          )
        : null,
    );

  return h(
    'div',
    { role: 'region', 'aria-label': 'Payments overview' },
    toolbar,
    state.error ? h(Alert, { type: 'error', showIcon: true, message: state.error, style: { marginBottom: 12 } }) : null,
    attention,
    h(DisputesSection, { data: disputes }),
    h(PayoutsSection, { range: payoutRange }),
    cards,
    tableBar,
    !d && state.loading
      ? h(Spin, null)
      : h(Table, {
          rowKey: 'id',
          size: 'middle',
          loading: state.loading,
          columns,
          dataSource: d?.items || [],
          locale: { emptyText: h(Empty, { description: 'No payments in this range' }) },
          expandable: { expandedRowRender: expanded },
          scroll: { x: 900 },
          pagination: {
            current: d?.page || page,
            pageSize,
            total: d?.total || 0,
            showSizeChanger: true,
            pageSizeOptions: ['10', '25', '50', '100'],
            showTotal: (n) => `${n} row${n === 1 ? '' : 's'}`,
            onChange: (p, ps) => {
              if (ps !== pageSize) {
                setPageSize(ps);
                setPage(1);
              } else setPage(p);
            },
          },
        }),
    h(RefundDialog, {
      row: refundRow,
      onClose: () => setRefundRow(null),
      onDone: () => {
        setRefundRow(null);
        load();
      },
    }),
    adding
      ? h(AddPaymentDialog, {
          onClose: () => setAdding(false),
          onDone: () => {
            setAdding(false);
            load();
          },
        })
      : null,
  );
}

ctx.render(h(PaymentsOverview));
