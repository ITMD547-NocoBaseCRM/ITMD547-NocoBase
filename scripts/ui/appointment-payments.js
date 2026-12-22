// BW-PAYMENTS appointment-panel v4 – Payments at the front desk, shown in the Appointment details drawer.
//
// Runs in NocoBase's JS block runtime. Everything goes through the @parlour/plugin-crm payment resources:
//   appointmentPayments:summary / recordManual / createLink – Receptionist, Manager, Admin
//   paymentAdmin:refund                                      – Manager, Admin
//   packageCredits:use / giveBack                            – Receptionist, Manager, Admin (package credits)
//   cardReaders:list / charge / status / cancel / simulateTap – Receptionist, Manager, Admin (Stripe card reader)
// The server checks the role on every call and computes every amount: the panel never decides what is owed, and
// it never shows card numbers (only the brand and last four digits Stripe reports). For roles the server refuses
// (Staff) the summary request fails with 401/403 and the panel renders nothing.

const { React } = ctx.libs;
const { Alert, Button, Checkbox, Input, Modal, Popconfirm, Radio, Space, Spin, Tag, Typography, message } = ctx.libs.antd;
const { useCallback, useEffect, useState } = React;
const h = React.createElement;

async function readAppointmentId() {
  const tries = [
    async () => (await ctx.getVar('ctx.popup.record'))?.id,
    async () => ctx.view?.inputArgs?.filterByTk,
    async () => ctx.popup?.record?.id,
    async () => (await ctx.getVar('ctx.record'))?.id,
    async () => ctx.record?.id,
  ];
  for (const t of tries) {
    try {
      const id = await t();
      if (id !== undefined && id !== null && id !== '') return String(id);
    } catch (e) {
      /* try the next source */
    }
  }
  return null;
}

const money = (c) => `$${(Number(c || 0) / 100).toFixed(2)}`;
const toInput = (c) => (Number(c || 0) / 100).toFixed(2);
const fmt = (v) => {
  if (!v) return '';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};
const errText = (e) => e?.response?.data?.errors?.[0]?.message || e?.message || 'Request failed.';
// One key per dialog, so a double click or a retry after a timeout is recorded once. (RunJS blocks have no
// `crypto` global; uniqueness per dialog is all that is needed here, the server does the rest.)
const newKey = () => `desk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 12)}`;

const STATUS_TAG = {
  not_required: ['default', 'Nothing to pay'],
  unpaid: ['orange', 'Unpaid'],
  pending: ['gold', 'Payment in progress'],
  partially_paid: ['blue', 'Partially paid'],
  paid: ['green', 'Paid'],
  partially_refunded: ['purple', 'Partially refunded'],
  refunded: ['default', 'Refunded'],
};
const METHOD = { cash: 'Cash', onlineCard: 'Card (online)', card: 'Card', bankTransfer: 'Bank transfer', mobilePayment: 'Mobile payment', other: 'Other' };
const REFUND_TAG = { pending: ['gold', 'Refund pending'], succeeded: ['green', 'Refunded'], failed: ['red', 'Refund failed'], cancelled: ['default', 'Cancelled'] };

function Row({ label, value, strong }) {
  return h(
    'div',
    { style: { display: 'flex', justifyContent: 'space-between', gap: 12, padding: '2px 0' } },
    h(Typography.Text, { type: strong ? undefined : 'secondary' }, label),
    h(Typography.Text, { strong: !!strong }, value),
  );
}

function CashDialog({ open, summary, onClose, onDone }) {
  const [method, setMethod] = useState('cash');
  const [amount, setAmount] = useState('');
  const [reference, setReference] = useState('');
  const [notes, setNotes] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [key, setKey] = useState(newKey());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!open) return;
    setMethod('cash');
    setAmount(summary.totalKnown && summary.outstandingCents > 0 ? toInput(summary.outstandingCents) : '');
    setReference('');
    setNotes('');
    setConfirmed(false);
    setError(null);
    setKey(newKey()); // one key per dialog: a double click or a retry after a timeout records the payment once
  }, [open]);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await ctx.api.request({
        url: 'appointmentPayments:recordManual',
        method: 'post',
        data: { appointmentId: summary.appointmentId, method, amount: amount.trim(), reference: reference.trim(), notes: notes.trim(), confirmed, idempotencyKey: key },
        skipNotify: true,
      });
      const out = res?.data?.data || {};
      message.success(out.duplicate ? 'This payment was already recorded.' : `${method === 'cash' ? 'Cash' : 'Payment'} of $${Number(amount).toFixed(2)} recorded.`);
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
      title: 'Record a payment received at the desk',
      onCancel: busy ? undefined : onClose,
      destroyOnClose: true,
      footer: [
        h(Button, { key: 'c', onClick: onClose, disabled: busy }, 'Cancel'),
        h(Button, { key: 'ok', type: 'primary', loading: busy, disabled: !confirmed || !amount.trim() || (method === 'other' && !reference.trim()), onClick: submit }, 'Record payment'),
      ],
    },
    h(
      Space,
      { direction: 'vertical', style: { width: '100%' } },
      h(Radio.Group, { value: method, onChange: (e) => setMethod(e.target.value), 'aria-label': 'Payment method' },
        h(Radio, { value: 'cash' }, 'Cash'),
        h(Radio, { value: 'other' }, 'Other (taken outside the CRM)'),
      ),
      h('label', null, h(Typography.Text, null, 'Amount received'), h(Input, { prefix: '$', value: amount, inputMode: 'decimal', placeholder: '0.00', 'aria-label': 'Amount received', onChange: (e) => setAmount(e.target.value) })),
      summary.totalKnown ? h(Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, `Outstanding: ${money(summary.outstandingCents)}. You cannot record more than that.`) : null,
      method === 'other'
        ? h('label', null, h(Typography.Text, null, 'Reference (required)'), h(Input, { value: reference, maxLength: 120, placeholder: 'e.g. card terminal receipt number', 'aria-label': 'Reference', onChange: (e) => setReference(e.target.value) }))
        : null,
      h('label', null, h(Typography.Text, null, 'Note (optional)'), h(Input.TextArea, { value: notes, maxLength: 500, autoSize: { minRows: 1, maxRows: 3 }, 'aria-label': 'Note', onChange: (e) => setNotes(e.target.value) })),
      h(Checkbox, { checked: confirmed, onChange: (e) => setConfirmed(e.target.checked) }, 'I have received this money from the customer.'),
      error ? h(Alert, { type: 'error', showIcon: true, message: error }) : null,
    ),
  );
}

function RefundDialog({ payment, refundable, onClose, onDone }) {
  const open = !!payment;
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [stillOwed, setStillOwed] = useState(null); // no default: staff must answer
  const [key, setKey] = useState(newKey());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const viaStripe = payment?.provider === 'stripe';

  useEffect(() => {
    if (!open) return;
    setAmount(toInput(refundable));
    setReason('');
    setConfirmed(false);
    setStillOwed(null);
    setError(null);
    setKey(newKey());
  }, [open, payment?.id]);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const data = { paymentId: payment.id, amount: amount.trim(), reason: reason.trim(), stillOwed, idempotencyKey: key };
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
    payment
      ? h(
          Space,
          { direction: 'vertical', style: { width: '100%' } },
          h(Typography.Text, null, `Payment of ${money(payment.amountCents)} · ${METHOD[payment.method] || payment.method}${payment.card ? ` · ${payment.card}` : ''} · ${fmt(payment.paidAt)}`),
          h(Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, `At most ${money(refundable)} can still be refunded on this payment.`),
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

function LinkDialog({ link, onClose }) {
  return h(
    Modal,
    { open: !!link, title: 'Payment link', onCancel: onClose, footer: h(Button, { onClick: onClose }, 'Done'), destroyOnClose: true },
    link
      ? h(
          'div',
          null,
          h(Typography.Paragraph, null, `Secure Stripe page for ${money(link.amountCents)}, valid until ${fmt(link.expiresAt)}. Send it to the customer directly (text or email). The payment appears here once Stripe confirms it.`),
          h(Input.TextArea, { readOnly: true, value: link.url, autoSize: true, 'aria-label': 'Payment link URL', onFocus: (e) => e.target.select() }),
          h(
            Button,
            {
              style: { marginTop: 8 },
              onClick: async () => {
                try {
                  await navigator.clipboard.writeText(link.url);
                  message.success('Link copied.');
                } catch (e) {
                  message.info('Select the link and copy it.');
                }
              },
            },
            'Copy link',
          ),
        )
      : null,
  );
}

function CreditsSection({ d, busy, onUse, onGiveBack }) {
  const lines = (d.credits || []).filter((c) => c.covered || (c.options && c.options.length));
  if (!lines.length) return null;
  const cancelled = d.appointmentStatus === 'cancelled';
  return h(
    'div',
    { role: 'group', 'aria-label': 'Package credits', style: { marginTop: 12, padding: '8px 10px', background: '#fafafa', borderRadius: 6 } },
    h(Typography.Text, { strong: true }, 'Package credits'),
    d.appointmentStatus === 'noShow' && lines.some((c) => c.covered)
      ? h(Alert, { type: 'warning', showIcon: true, style: { margin: '6px 0' }, message: 'No-show: the package credit stays used unless you give it back.' })
      : null,
    lines.map((c) =>
      h(
        'div',
        { key: c.lineId, style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', padding: '4px 0' } },
        h(Typography.Text, null, `${c.serviceName} (${money(c.priceCents)})`),
        c.covered
          ? h(
              Space,
              { size: 4 },
              h(Tag, { color: 'green' }, `Covered by ${c.covered.name}`),
              h(Button, { size: 'small', type: 'link', loading: busy === `back-${c.covered.useId}`, onClick: () => onGiveBack(c) }, 'Give credit back'),
            )
          : cancelled
            ? null
            : c.options.map((o) =>
                h(
                  Popconfirm,
                  { key: o.purchaseId, title: `Use a ${o.name} credit?`, description: `Covers ${c.serviceName} on this appointment. ${o.remaining - 1} credit${o.remaining - 1 === 1 ? '' : 's'} left afterwards.`, onConfirm: () => onUse(c, o) },
                  h(Button, { size: 'small', loading: busy === `use-${c.lineId}` }, `Use ${o.name} credit (${o.remaining} left)`),
                ),
              ),
      ),
    ),
  );
}

// Charge on a Stripe card reader: choose the reader and amount, the reader asks for the card, the dialog follows it
// until the card is approved (recorded by the server), declined or cancelled. In test mode a simulated reader is
// "tapped" with the buttons shown here.
function ReaderDialog({ appointmentId, owed, onClose, onDone }) {
  const [readers, setReaders] = useState(null);
  const [testMode, setTestMode] = useState(false);
  const [readerId, setReaderId] = useState(undefined);
  const [amount, setAmount] = useState(toInput(owed));
  const [key, setKey] = useState(newKey);
  const [run, setRun] = useState(null); // { attemptId, amountCents, outcome, message }
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    ctx.api
      .request({ url: 'cardReaders:list', method: 'post', data: {}, skipNotify: true })
      .then((res) => {
        const d = res?.data?.data || {};
        const list = d.readers || [];
        setReaders(list);
        setTestMode(!!d.testMode);
        const first = list.find((r) => r.status === 'online' && !r.busy) || list[0];
        if (first) setReaderId(first.id);
      })
      .catch((e) => {
        setReaders([]);
        setError(errText(e));
      });
  }, []);
  // Follow the reader while it waits for the card.
  useEffect(() => {
    if (!run || run.outcome !== 'waiting') return undefined;
    let stop = false;
    const tick = async () => {
      try {
        const res = await ctx.api.request({ url: 'cardReaders:status', method: 'post', data: { attemptId: run.attemptId }, skipNotify: true });
        const s = res?.data?.data || {};
        if (stop) return;
        if (s.outcome !== 'waiting') setRun((r) => ({ ...r, outcome: s.outcome, message: s.message || null }));
        if (s.outcome === 'succeeded') {
          message.success(`${money(run.amountCents)} paid on the card reader.`);
          onDone();
        }
      } catch (e) {
        if (!stop) setError(errText(e));
      }
    };
    const t = setInterval(tick, 2000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [run && run.attemptId, run && run.outcome]);

  const start = async () => {
    setBusy('start');
    setError('');
    try {
      const res = await ctx.api.request({ url: 'cardReaders:charge', method: 'post', data: { appointmentId, readerId, amount, idempotencyKey: key }, skipNotify: true });
      const d = res?.data?.data || {};
      setRun({ attemptId: d.attemptId, amountCents: d.amountCents ?? Math.round(Number(amount) * 100), outcome: 'waiting', message: null });
    } catch (e) {
      setError(errText(e));
      setKey(newKey()); // nothing was charged; a new try gets a new key
    } finally {
      setBusy('');
    }
  };
  const act = async (url, data, name) => {
    setBusy(name);
    try {
      const res = await ctx.api.request({ url, method: 'post', data: { attemptId: run.attemptId, ...data }, skipNotify: true });
      const s = res?.data?.data || {};
      if (s.outcome && s.outcome !== 'waiting') setRun((r) => ({ ...r, outcome: s.outcome, message: s.message || null }));
      if (s.outcome === 'succeeded') onDone();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy('');
    }
  };
  const again = () => {
    setRun(null);
    setKey(newKey());
    setError('');
  };
  const reader = readers && readers.find((r) => r.id === readerId);
  const waiting = run && run.outcome === 'waiting';
  const footer = !run
    ? [h(Button, { key: 'x', onClick: onClose }, 'Close'), h(Button, { key: 'go', type: 'primary', loading: busy === 'start', disabled: !readerId || !amount.trim(), onClick: start }, 'Send to reader')]
    : waiting
      ? [h(Button, { key: 'cancel', danger: true, loading: busy === 'cancel', onClick: () => act('cardReaders:cancel', {}, 'cancel') }, 'Cancel payment')]
      : run.outcome === 'succeeded'
        ? [h(Button, { key: 'done', type: 'primary', onClick: onClose }, 'Done')]
        : [h(Button, { key: 'x', onClick: onClose }, 'Close'), h(Button, { key: 'again', type: 'primary', onClick: again }, 'Try again')];
  return h(
    Modal,
    { open: true, title: 'Charge on card reader', onCancel: waiting ? undefined : onClose, closable: !waiting, maskClosable: false, footer, destroyOnClose: true },
    error ? h(Alert, { type: 'error', showIcon: true, message: error, style: { marginBottom: 12 } }) : null,
    !run
      ? readers === null
        ? h(Spin, { size: 'small' })
        : readers.length === 0
          ? h(Alert, { type: 'info', showIcon: true, message: 'No card reader is set up yet. Admin or Manager adds one in Settings → Payment Settings → Card readers.' })
          : h(
              'div',
              null,
              h('div', { style: { marginBottom: 4 } }, 'Reader'),
              h(
                Radio.Group,
                { value: readerId, onChange: (e) => setReaderId(e.target.value), 'aria-label': 'Card reader' },
                h(
                  Space,
                  { direction: 'vertical' },
                  ...readers.map((r) => h(Radio, { key: r.id, value: r.id, disabled: r.status !== 'online' || r.busy }, `${r.label}${r.simulated ? ' (simulated)' : ''}${r.status !== 'online' ? ' · offline' : r.busy ? ' · busy' : ''}`)),
                ),
              ),
              h('div', { style: { margin: '12px 0 4px' } }, 'Amount'),
              h(Input, { prefix: '$', inputMode: 'decimal', value: amount, onChange: (e) => setAmount(e.target.value), 'aria-label': 'Amount to charge', style: { maxWidth: 180 } }),
              h(Typography.Text, { type: 'secondary', style: { display: 'block', fontSize: 12, marginTop: 4 } }, `Outstanding: ${money(owed)}`),
            )
      : waiting
        ? h(
            'div',
            { role: 'status' },
            h(Space, null, h(Spin, { size: 'small' }), h(Typography.Text, null, `Waiting for the card on ${reader ? reader.label : 'the reader'}: ${money(run.amountCents)}`)),
            h(Typography.Paragraph, { type: 'secondary', style: { marginTop: 8 } }, 'Ask the customer to tap, insert or swipe their card. This updates by itself.'),
            testMode && reader && reader.simulated
              ? h(
                  Space,
                  { wrap: true },
                  h(Button, { loading: busy === 'tap', onClick: () => act('cardReaders:simulateTap', {}, 'tap') }, 'Simulate approved card'),
                  h(Button, { loading: busy === 'decline', onClick: () => act('cardReaders:simulateTap', { decline: true }, 'decline') }, 'Simulate declined card'),
                )
              : null,
          )
        : run.outcome === 'succeeded'
          ? h(Alert, { type: 'success', showIcon: true, message: `${money(run.amountCents)} paid on the card reader.` })
          : run.outcome === 'cancelled'
            ? h(Alert, { type: 'info', showIcon: true, message: 'Payment cancelled. Nothing was charged.' })
            : h(Alert, { type: 'warning', showIcon: true, message: run.message || 'The card was not accepted.', description: 'Nothing was charged.' }),
  );
}

function Panel({ appointmentId }) {
  const [state, setState] = useState({ loading: true, data: null, error: null, hidden: false });
  const [dialog, setDialog] = useState(null); // 'cash' | { refund: payment }
  const [link, setLink] = useState(null);
  const [busy, setBusy] = useState('');
  const [giveBack, setGiveBack] = useState(null);
  const [giveReason, setGiveReason] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await ctx.api.request({ url: 'appointmentPayments:summary', method: 'post', data: { appointmentId }, skipNotify: true });
      setState({ loading: false, data: res?.data?.data, error: null, hidden: false });
    } catch (e) {
      const status = e?.response?.status;
      if (status === 401 || status === 403) setState({ loading: false, data: null, error: null, hidden: true });
      else setState({ loading: false, data: null, error: errText(e), hidden: false });
    }
  }, [appointmentId]);

  useEffect(() => {
    load();
  }, [load]);

  const createLink = async () => {
    if (busy) return;
    setBusy('link');
    try {
      const res = await ctx.api.request({ url: 'appointmentPayments:createLink', method: 'post', data: { appointmentId }, skipNotify: true });
      setLink(res?.data?.data || null);
    } catch (e) {
      message.error(errText(e));
    } finally {
      setBusy('');
      load();
    }
  };

  const creditAct = async (key, action, data, okText) => {
    if (busy) return;
    setBusy(key);
    try {
      await ctx.api.request({ url: `packageCredits:${action}`, method: 'post', data, skipNotify: true });
      message.success(okText);
      return true;
    } catch (e) {
      message.error(errText(e));
      return false;
    } finally {
      setBusy('');
      load();
    }
  };

  if (state.hidden) return null;
  if (state.loading) return h(Spin, { size: 'small' });
  if (state.error) return h(Alert, { type: 'error', showIcon: true, message: 'Payments could not be loaded', description: state.error });
  const d = state.data;
  if (!d) return null;

  const tag = STATUS_TAG[d.paymentStatus] || ['default', d.paymentStatus];
  const cancelled = d.appointmentStatus === 'cancelled';
  const owed = d.totalKnown ? d.outstandingCents - (d.pendingCents || 0) : 0;
  const refundedOn = (paymentId) => d.refunds.filter((r) => r.paymentId === paymentId && r.status !== 'failed' && r.status !== 'cancelled').reduce((a, r) => a + Number(r.amountCents || 0), 0);
  const received = d.payments.filter((p) => p.status === 'paid' && p.amountCents > 0);

  const header = h(
    'div',
    { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
    h(Typography.Title, { level: 5, style: { margin: 0 } }, 'Payments'),
    h(Tag, { color: tag[0] }, tag[1]),
  );

  const totals = h(
    'div',
    { style: { marginTop: 8, maxWidth: 360 } },
    h(Row, { label: 'Appointment total', value: d.totalKnown ? money(d.totalCents) : 'Price not set' }),
    h(Row, { label: 'Paid', value: money(d.paidCents) }),
    d.refundedCents ? h(Row, { label: 'Refunded', value: `−${money(d.refundedCents)}` }) : null,
    d.coveredCents ? h(Row, { label: 'Covered by package credits', value: `−${money(d.coveredCents)}` }) : null,
    d.waivedCents ? h(Row, { label: 'Price lowered by refunds', value: `−${money(d.waivedCents)}` }) : null,
    d.pendingCents ? h(Row, { label: 'In progress (not yet confirmed)', value: money(d.pendingCents) }) : null,
    d.totalKnown ? h(Row, { label: 'Outstanding', value: money(d.outstandingCents), strong: true }) : null,
  );

  const notes = [];
  if (!d.totalKnown) notes.push(h(Alert, { key: 'price', type: 'warning', showIcon: true, message: 'Some services on this appointment have no price, so the balance cannot be calculated. Cash can still be recorded; online payment is not available.' }));
  if (cancelled && d.netCents > 0) notes.push(h(Alert, { key: 'cxl', type: 'warning', showIcon: true, message: `This appointment is cancelled and ${money(d.netCents)} was paid. Admin or Manager decides whether to refund it.` }));
  if (d.pendingCents) notes.push(h(Typography.Text, { key: 'pend', type: 'secondary', style: { display: 'block', fontSize: 12 } }, 'A card payment is in progress. It is added here once Stripe confirms it.'));

  const buttons = [];
  if (!cancelled && d.actions.cash && (!d.totalKnown || owed > 0)) {
    buttons.push(h(Button, { key: 'cash', type: 'primary', onClick: () => setDialog('cash') }, 'Record payment'));
  }
  if (!cancelled && d.actions.cash && d.totalKnown && owed >= 50) {
    buttons.push(h(Button, { key: 'reader', onClick: () => setDialog('reader') }, 'Charge on card reader'));
  }
  if (!cancelled && d.actions.link && d.totalKnown && owed > 0) {
    buttons.push(
      h(
        Popconfirm,
        {
          key: 'link',
          title: `Create a payment link for ${money(owed)}?`,
          description: d.openLinks.length ? 'The earlier link stops working.' : 'The link is valid for 24 hours.',
          onConfirm: createLink,
        },
        h(Button, { loading: busy === 'link' }, d.openLinks.length ? 'New payment link' : 'Create payment link'),
      ),
    );
  }

  const paymentRows = d.payments.length
    ? h(
        'ul',
        { style: { listStyle: 'none', padding: 0, margin: '8px 0 0' }, 'aria-label': 'Payments received' },
        d.payments.map((p) => {
          const left = p.status === 'paid' && p.amountCents > 0 ? p.amountCents - refundedOn(p.id) : 0;
          return h(
            'li',
            { key: p.id, style: { padding: '6px 0', borderTop: '1px solid #f0f0f0', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
            h(Typography.Text, { strong: true, type: p.amountCents < 0 ? 'secondary' : undefined }, p.amountCents < 0 ? `−${money(-p.amountCents)}` : money(p.amountCents)),
            h(Typography.Text, null, p.amountCents < 0 ? `Refund · ${METHOD[p.method] || p.method}` : METHOD[p.method] || p.method),
            p.card ? h(Typography.Text, { type: 'secondary' }, p.card) : null,
            h(Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, fmt(p.paidAt)),
            p.receiptUrl ? h('a', { href: p.receiptUrl, target: '_blank', rel: 'noopener noreferrer', style: { fontSize: 12 } }, 'Receipt') : null,
            d.actions.refund && left > 0
              ? h(Button, { size: 'small', danger: true, type: 'link', onClick: () => setDialog({ refund: p, refundable: left }) }, 'Refund')
              : null,
          );
        }),
      )
    : h(Typography.Text, { type: 'secondary', style: { display: 'block', marginTop: 8 } }, 'No payments yet.');

  const refundRows = d.refunds.filter((r) => r.status !== 'succeeded').length
    ? h(
        'div',
        { style: { marginTop: 6 } },
        d.refunds
          .filter((r) => r.status !== 'succeeded')
          .map((r) => {
            const t = REFUND_TAG[r.status] || ['default', r.status];
            return h('div', { key: r.id, style: { fontSize: 12 } }, h(Tag, { color: t[0] }, t[1]), `${money(r.amountCents)} · ${r.reason || ''} · ${fmt(r.at)}`);
          }),
      )
    : null;

  const openLinks = d.openLinks.length
    ? h(Typography.Text, { type: 'secondary', style: { display: 'block', marginTop: 6, fontSize: 12 } }, `Payment link sent for ${money(d.openLinks[0].amountCents)}, valid until ${fmt(d.openLinks[0].expiresAt)}.`)
    : null;

  return h(
    'div',
    { role: 'region', 'aria-label': 'Payments' },
    header,
    totals,
    ...notes,
    buttons.length ? h(Space, { wrap: true, style: { marginTop: 10 } }, ...buttons) : null,
    openLinks,
    h(CreditsSection, {
      d,
      busy,
      onUse: (c, o) => creditAct(`use-${c.lineId}`, 'use', { appointmentId: d.appointmentId, lineId: c.lineId, purchaseId: o.purchaseId }, `${c.serviceName} is covered by the package.`),
      onGiveBack: (c) => {
        setGiveReason(d.appointmentStatus === 'noShow' ? 'No-show: not charged' : '');
        setGiveBack(c);
      },
    }),
    paymentRows,
    refundRows,
    h(
      Modal,
      {
        open: !!giveBack,
        title: 'Give the package credit back?',
        onCancel: () => setGiveBack(null),
        destroyOnClose: true,
        okText: 'Give credit back',
        okButtonProps: { disabled: !giveReason.trim(), loading: !!giveBack && busy === `back-${giveBack.covered.useId}` },
        onOk: async () => {
          const ok = await creditAct(`back-${giveBack.covered.useId}`, 'giveBack', { useId: giveBack.covered.useId, reason: giveReason.trim() }, 'The credit is back on the package.');
          if (ok) setGiveBack(null);
        },
      },
      giveBack
        ? h(
            Space,
            { direction: 'vertical', style: { width: '100%' } },
            h(Typography.Text, null, `${giveBack.serviceName} will no longer be covered by ${giveBack.covered.name}; the appointment owes it again.`),
            h('label', null, h(Typography.Text, null, 'Reason (required)'), h(Input, { value: giveReason, maxLength: 300, 'aria-label': 'Reason for giving the credit back', onChange: (e) => setGiveReason(e.target.value) })),
          )
        : null,
    ),
    h(CashDialog, { open: dialog === 'cash', summary: d, onClose: () => setDialog(null), onDone: () => { setDialog(null); load(); } }),
    dialog === 'reader' ? h(ReaderDialog, { appointmentId: d.appointmentId || appointmentId, owed, onClose: () => { setDialog(null); load(); }, onDone: () => load() }) : null,
    h(RefundDialog, { payment: dialog && dialog.refund ? dialog.refund : null, refundable: dialog && dialog.refund ? dialog.refundable : 0, onClose: () => setDialog(null), onDone: () => { setDialog(null); load(); } }),
    h(LinkDialog, { link, onClose: () => setLink(null) }),
  );
}

const appointmentId = await readAppointmentId();
if (!appointmentId) ctx.render(null);
else ctx.render(h(Panel, { appointmentId }));
