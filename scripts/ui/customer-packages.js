// BW-PACKAGES customer-panel v1 – "Packages" in the customer profile (Receptionist, Manager, Admin).
//
// Runs in NocoBase's JS block runtime. Everything goes through packageCredits:* (@parlour/plugin-crm), which checks
// the role on the server; for Staff the summary is refused and the panel renders nothing. Prices, sessions,
// expiry and credits are computed on the server.
//
// Owner rules: packages are sold at the desk (cash with confirmation, or a Stripe payment link); credits exist once
// paid; expiry is set per package; refunds of unused credits are decided by Admin / Manager (Payments page).

const { React } = ctx.libs;
const { Alert, Button, Checkbox, Empty, Input, Modal, Popconfirm, Select, Space, Spin, Tag, Typography, message } = ctx.libs.antd;
const { useCallback, useEffect, useState } = React;
const h = React.createElement;

async function readCustomerId() {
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
const day = (v) => {
  if (!v) return '';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { dateStyle: 'medium' });
};
const errText = (e) => e?.response?.data?.errors?.[0]?.message || e?.message || 'Request failed.';
const newKey = () => `pkg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 12)}`;
const STATE_TAG = { active: ['green', 'Active'], pending: ['gold', 'Waiting for payment'], expired: ['default', 'Expired'], refunded: ['purple', 'Refunded'], cancelled: ['default', 'Not paid'] };

function copy(url) {
  navigator.clipboard.writeText(url).then(() => message.success('Link copied.'), () => message.info('Select the link and copy it.'));
}

function Panel({ customerId }) {
  const [state, setState] = useState({ loading: true, data: null, error: null, hidden: false });
  const [pkgId, setPkgId] = useState(null);
  const [cashOpen, setCashOpen] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [cashKey, setCashKey] = useState(newKey());
  const [busy, setBusy] = useState('');
  const [link, setLink] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await ctx.api.request({ url: 'packageCredits:summary', method: 'post', data: { customerId }, skipNotify: true });
      setState({ loading: false, data: res?.data?.data, error: null, hidden: false });
    } catch (e) {
      const status = e?.response?.status;
      if (status === 401 || status === 403) setState({ loading: false, data: null, error: null, hidden: true });
      else setState({ loading: false, data: null, error: errText(e), hidden: false });
    }
  }, [customerId]);

  useEffect(() => {
    load();
  }, [load]);

  const sell = async (method) => {
    if (busy) return;
    setBusy(method);
    setError(null);
    try {
      const data = method === 'cash' ? { customerId, packageId: pkgId, method, confirmed, idempotencyKey: cashKey } : { customerId, packageId: pkgId, method };
      const res = await ctx.api.request({ url: 'packageCredits:sell', method: 'post', data, skipNotify: true });
      const out = res?.data?.data || {};
      if (method === 'cash') {
        message.success(out.duplicate ? 'This sale was already recorded.' : 'Package sold. The credits are ready to use.');
        setCashOpen(false);
      } else setLink(out);
    } catch (e) {
      if (method === 'cash') setError(errText(e));
      else message.error(errText(e));
    } finally {
      setBusy('');
      load();
    }
  };

  if (state.hidden) return null;
  if (state.loading) return h(Spin, { size: 'small' });
  if (state.error) return h(Alert, { type: 'error', showIcon: true, message: 'Packages could not be loaded', description: state.error });
  const d = state.data;
  if (!d) return null;
  const chosen = d.packages.find((p) => p.id === pkgId) || null;

  const rows = d.purchases.length
    ? d.purchases.map((p) => {
        const tag = STATE_TAG[p.state] || ['default', p.state];
        const facts = [];
        if (p.state === 'active') facts.push(`${p.remaining} of ${p.sessions} left`);
        if (p.purchasedAt) facts.push(`Bought ${day(p.purchasedAt)}`);
        if (p.state === 'active') facts.push(p.expiresAt ? `Expires ${day(p.expiresAt)}` : 'No expiry');
        if (p.state === 'expired' && p.expiresAt) facts.push(`Expired ${day(p.expiresAt)}`);
        return h(
          'div',
          { key: p.id, style: { padding: '8px 0', borderTop: '1px solid #f0f0f0' } },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' } }, h('strong', null, p.name), h(Tag, { color: tag[0] }, tag[1])),
          facts.length ? h(Typography.Text, { type: 'secondary', style: { display: 'block', fontSize: 12 } }, facts.join(' · ')) : null,
          p.checkoutUrl ? h(Button, { size: 'small', type: 'link', style: { padding: 0 }, onClick: () => copy(p.checkoutUrl) }, 'Copy payment link') : null,
          p.uses.length
            ? h(
                'details',
                { style: { marginTop: 2, fontSize: 12 } },
                h('summary', { style: { cursor: 'pointer' } }, `Credit history (${p.uses.length})`),
                h('ul', { style: { margin: '4px 0 0', paddingLeft: 18 } }, p.uses.map((u) => h('li', { key: u.id }, `${day(u.at)} · appointment #${u.appointmentId} · ${u.status === 'used' ? 'used' : `given back${u.reason ? ` (${u.reason})` : ''}`}`))),
              )
            : null,
        );
      })
    : [h(Empty, { key: 'e', image: Empty.PRESENTED_IMAGE_SIMPLE, description: 'No packages yet' })];

  const sellable = d.packages.filter((p) => p.sellable);
  const notReady = d.packages.filter((p) => !p.sellable);

  return h(
    'div',
    { role: 'region', 'aria-label': 'Packages' },
    h(Typography.Title, { level: 5, style: { marginTop: 0 } }, 'Packages'),
    ...rows,
    h(
      'div',
      { style: { marginTop: 10 } },
      h(
        Space,
        { wrap: true },
        h(Select, {
          value: pkgId,
          placeholder: 'Choose a package',
          style: { width: 280 },
          'aria-label': 'Package to sell',
          onChange: setPkgId,
          options: d.packages.map((p) => ({ value: p.id, disabled: !p.sellable, label: `${p.name} – ${money(p.priceCents)} (${p.sessions} sessions)${p.sellable ? '' : ' – not set up'}` })),
        }),
        h(
          Button,
          {
            disabled: !chosen || !d.cashEnabled,
            onClick: () => {
              setConfirmed(false);
              setError(null);
              setCashKey(newKey());
              setCashOpen(true);
            },
          },
          'Cash received',
        ),
        h(
          Popconfirm,
          { title: 'Send a payment link?', description: chosen ? `${chosen.name}, ${money(chosen.priceCents)}. Credits are added once the customer pays.` : '', onConfirm: () => sell('link'), disabled: !chosen || !d.linksEnabled },
          h(Button, { type: 'primary', disabled: !chosen || !d.linksEnabled, loading: busy === 'link' }, 'Send payment link'),
        ),
      ),
      chosen
        ? h(Typography.Text, { type: 'secondary', style: { display: 'block', fontSize: 12, marginTop: 4 } }, `Credits for: ${chosen.creditServices.join(', ')} · ${chosen.validityMonths ? `valid ${chosen.validityMonths} months` : 'no expiry'}`)
        : null,
      !sellable.length && notReady.length
        ? h(Alert, { type: 'info', showIcon: true, style: { marginTop: 8 }, message: 'No package is ready to sell yet: Admin or Manager chooses each package’s services in Settings → Payment Settings → Packages.' })
        : null,
    ),
    h(
      Modal,
      {
        open: cashOpen,
        title: 'Record a cash package sale',
        onCancel: busy ? undefined : () => setCashOpen(false),
        destroyOnClose: true,
        footer: [
          h(Button, { key: 'c', onClick: () => setCashOpen(false), disabled: !!busy }, 'Cancel'),
          h(Button, { key: 'ok', type: 'primary', disabled: !confirmed, loading: busy === 'cash', onClick: () => sell('cash') }, 'Record sale'),
        ],
      },
      chosen
        ? h(
            Space,
            { direction: 'vertical', style: { width: '100%' } },
            h(Typography.Text, null, `${chosen.name}: ${money(chosen.priceCents)} for ${chosen.sessions} sessions.`),
            h(Checkbox, { checked: confirmed, onChange: (e) => setConfirmed(e.target.checked) }, `I have received ${money(chosen.priceCents)} from the customer.`),
            error ? h(Alert, { type: 'error', showIcon: true, message: error }) : null,
          )
        : null,
    ),
    h(
      Modal,
      { open: !!link, title: 'Package payment link', onCancel: () => setLink(null), footer: h(Button, { onClick: () => setLink(null) }, 'Done'), destroyOnClose: true },
      link
        ? h(
            'div',
            null,
            h(Typography.Paragraph, null, `Secure Stripe page for ${link.name} (${money(link.amountCents)}), valid for 24 hours. Send it to the customer; the credits appear here once Stripe confirms the payment.`),
            h(Input.TextArea, { readOnly: true, value: link.url, autoSize: true, 'aria-label': 'Package link URL', onFocus: (e) => e.target.select() }),
            h(Button, { style: { marginTop: 8 }, onClick: () => copy(link.url) }, 'Copy link'),
          )
        : null,
    ),
  );
}

const customerId = await readCustomerId();
if (!customerId) ctx.render(null);
else ctx.render(h(Panel, { customerId }));
