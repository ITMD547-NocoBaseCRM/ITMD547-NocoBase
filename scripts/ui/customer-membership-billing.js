// BW-MEMBERSHIP billing-panel v2 – "Membership billing" in the customer profile (Receptionist, Manager, Admin).
//
// Runs in NocoBase's JS block runtime. Everything goes through membershipBilling:* (@parlour/plugin-crm), which
// checks the role on the server; for Staff the summary is refused and the panel renders nothing. Card details are
// entered only on Stripe's page; the CRM never sees them.
//
// Owner rules: the desk sends a Stripe link; the customer agrees to monthly billing on Stripe's page; cancelling
// stops future charges and benefits continue to the end of the paid month (no refund); a failed charge pauses the
// membership while Stripe retries; members set up by hand stay manual unless staff send them a link.
// "Portal link" (v2): a 7-day link to Stripe's customer portal, where the member updates the card, downloads
// receipts, cancels at the end of the paid month or switches plans (Stripe's standard proration on the next bill).

const { React } = ctx.libs;
const { Alert, Button, Empty, Input, Modal, Popconfirm, Select, Space, Spin, Tag, Typography, message } = ctx.libs.antd;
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
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? new Date(`${v}T12:00:00`) : new Date(v);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { dateStyle: 'medium' });
};
const errText = (e) => e?.response?.data?.errors?.[0]?.message || e?.message || 'Request failed.';
const STATUS_TAG = { active: ['green', 'Active'], paused: ['gold', 'Paused'], cancelled: ['default', 'Cancelled'], expired: ['default', 'Expired'] };

function LinkDialog({ link, onClose }) {
  return h(
    Modal,
    { open: !!link, title: 'Membership sign-up link', onCancel: onClose, footer: h(Button, { onClick: onClose }, 'Done'), destroyOnClose: true },
    link
      ? h(
          'div',
          null,
          h(
            Typography.Paragraph,
            null,
            `Secure Stripe page for ${link.plan} at ${money(link.amountCents)} per month, valid until ${new Date(link.expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}. ` +
              (link.firstChargeOn ? `The customer has paid until ${day(link.firstChargeOn)}, so the first charge is on that date. ` : 'The first month is charged when the customer finishes. ') +
              'Send it to the customer directly (text or email). The membership appears here once Stripe confirms it.',
          ),
          h(Input.TextArea, { readOnly: true, value: link.url, autoSize: true, 'aria-label': 'Membership link URL', onFocus: (e) => e.target.select() }),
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

function PortalDialog({ portal, onClose }) {
  return h(
    Modal,
    { open: !!portal, title: 'Customer portal link', onCancel: onClose, footer: h(Button, { onClick: onClose }, 'Done'), destroyOnClose: true },
    portal
      ? h(
          'div',
          null,
          h(
            Typography.Paragraph,
            null,
            `On Stripe's page the member can update their card, download receipts, cancel at the end of the paid month or switch plans. Valid until ${new Date(portal.expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}; a new link replaces this one. Send it only to the member (text or email): anyone with the link can manage this membership.`,
          ),
          h(Input.TextArea, { readOnly: true, value: portal.url, autoSize: true, 'aria-label': 'Customer portal link URL', onFocus: (e) => e.target.select() }),
          h(
            Button,
            {
              style: { marginTop: 8 },
              onClick: async () => {
                try {
                  await navigator.clipboard.writeText(portal.url);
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

function MembershipRow({ m, busy, onCancel, onResume, onPortal }) {
  const tag = STATUS_TAG[m.status] || ['default', m.status];
  const stripe = m.billing === 'stripe';
  const live = m.status === 'active' || m.status === 'paused';
  const facts = [];
  if (m.startDate) facts.push(`Since ${day(m.startDate)}`);
  if (live && m.renewalDate) facts.push(stripe ? (m.cancelAtPeriodEnd ? `Ends ${day(m.renewalDate)}` : `Next charge ${day(m.renewalDate)}`) : `Renews ${day(m.renewalDate)}`);
  if (m.endDate && !live) facts.push(`Ended ${day(m.endDate)}`);
  return h(
    'div',
    { style: { padding: '10px 0', borderTop: '1px solid #f0f0f0' } },
    h(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' } },
      h('strong', null, m.plan),
      h(Tag, { color: tag[0] }, tag[1]),
      h(Tag, { color: stripe ? 'blue' : undefined }, stripe ? 'Automatic (Stripe)' : 'Paid at the desk'),
      m.cancelAtPeriodEnd && live ? h(Tag, { color: 'orange' }, 'Cancels at period end') : null,
    ),
    facts.length ? h(Typography.Text, { type: 'secondary', style: { display: 'block', fontSize: 12, marginTop: 2 } }, facts.join(' · ')) : null,
    m.paymentProblem
      ? h(Alert, { type: 'warning', showIcon: true, style: { marginTop: 6 }, message: 'The last monthly payment failed. Benefits are paused while Stripe retries the card; the customer can update the card from Stripe’s email.' })
      : null,
    stripe && live
      ? h(
          Space,
          { size: 4, style: { marginTop: 6 } },
          m.cancelAtPeriodEnd
            ? h(Button, { size: 'small', loading: busy === `resume-${m.id}`, onClick: () => onResume(m) }, 'Keep membership')
            : h(
                Popconfirm,
                {
                  title: 'Cancel this membership?',
                  description: m.renewalDate ? `No more charges. Benefits continue until ${day(m.renewalDate)}. Nothing is refunded.` : 'No more charges. Benefits continue until the end of the paid month. Nothing is refunded.',
                  okText: 'Cancel membership',
                  cancelText: 'Keep it',
                  onConfirm: () => onCancel(m),
                },
                h(Button, { size: 'small', danger: true, loading: busy === `cancel-${m.id}` }, 'Cancel at end of month'),
              ),
          h(Button, { size: 'small', loading: busy === `portal-${m.id}`, onClick: () => onPortal(m) }, 'Portal link'),
        )
      : null,
  );
}

function Panel({ customerId }) {
  const [state, setState] = useState({ loading: true, data: null, error: null, hidden: false });
  const [planId, setPlanId] = useState(null);
  const [busy, setBusy] = useState('');
  const [link, setLink] = useState(null);
  const [portal, setPortal] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await ctx.api.request({ url: 'membershipBilling:summary', method: 'post', data: { customerId }, skipNotify: true });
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

  const act = async (key, action, data, onOk) => {
    if (busy) return;
    setBusy(key);
    try {
      const res = await ctx.api.request({ url: `membershipBilling:${action}`, method: 'post', data, skipNotify: true });
      onOk(res?.data?.data || {});
    } catch (e) {
      message.error(errText(e));
    } finally {
      setBusy('');
      load();
    }
  };

  if (state.hidden) return null;
  if (state.loading) return h(Spin, { size: 'small' });
  if (state.error) return h(Alert, { type: 'error', showIcon: true, message: 'Membership billing could not be loaded', description: state.error });
  const d = state.data;
  if (!d) return null;

  const live = d.memberships.filter((m) => m.status === 'active' || m.status === 'paused');
  const automatic = live.find((m) => m.billing === 'stripe');
  const manual = live.find((m) => m.billing !== 'stripe');
  const chosen = d.plans.find((p) => p.id === planId) || null;

  const header = h(Typography.Title, { level: 5, style: { marginTop: 0 } }, 'Membership billing');

  let start = null;
  if (!d.online) {
    start = h(Alert, { type: 'info', showIcon: true, message: 'Automatic membership billing needs Stripe, which is not set up on the server.' });
  } else if (automatic) {
    start = null; // one automatically billed membership at a time; cancel it to change plans
  } else if (!d.plans.length) {
    start = h(Typography.Text, { type: 'secondary' }, 'There are no active membership plans.');
  } else {
    start = h(
      'div',
      { style: { marginTop: 8 } },
      manual ? h(Typography.Text, { style: { display: 'block', marginBottom: 6 } }, `${manual.plan} is paid at the desk. To switch to automatic monthly billing, send a link:`) : null,
      h(
        Space,
        { wrap: true },
        h(Select, {
          value: planId,
          placeholder: 'Choose a plan',
          style: { width: 240 },
          'aria-label': 'Membership plan',
          onChange: setPlanId,
          options: d.plans.map((p) => ({ value: p.id, label: `${p.name} – ${money(p.monthlyCents)}/month` })),
        }),
        h(
          Popconfirm,
          {
            title: 'Create a membership link?',
            description: chosen ? `${chosen.name}, ${money(chosen.monthlyCents)} every month until cancelled. The customer agrees and enters a card on Stripe's page.` : '',
            onConfirm: () => act('link', 'createLink', { customerId: d.customerId, membershipId: planId }, (out) => setLink(out)),
            disabled: !planId,
          },
          h(Button, { type: 'primary', disabled: !planId, loading: busy === 'link' }, d.openLinks.length ? 'New membership link' : 'Create membership link'),
        ),
      ),
      !d.hasEmail ? h(Typography.Text, { type: 'secondary', style: { display: 'block', fontSize: 12, marginTop: 4 } }, 'No email on file: the customer enters one on the Stripe page for receipts.') : null,
      d.openLinks.length
        ? h(Typography.Text, { type: 'secondary', style: { display: 'block', fontSize: 12, marginTop: 4 } }, `Link sent for ${d.openLinks[0].plan}, valid until ${new Date(d.openLinks[0].expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}. A new link replaces it.`)
        : null,
    );
  }

  return h(
    'div',
    { role: 'region', 'aria-label': 'Membership billing' },
    header,
    d.memberships.length
      ? h(
          'div',
          null,
          d.memberships.map((m) =>
            h(MembershipRow, {
              key: m.id,
              m,
              busy,
              onCancel: (row) => act(`cancel-${row.id}`, 'cancel', { customerMembershipId: row.id }, (out) => message.success(out.endsOn ? `Cancelled. Benefits continue until ${day(out.endsOn)}.` : 'Cancelled at the end of the paid month.')),
              onResume: (row) => act(`resume-${row.id}`, 'resume', { customerMembershipId: row.id }, () => message.success('The membership continues; monthly billing goes on.')),
              onPortal: (row) => act(`portal-${row.id}`, 'portalLink', { customerMembershipId: row.id }, (out) => setPortal(out)),
            }),
          ),
        )
      : h(Empty, { image: Empty.PRESENTED_IMAGE_SIMPLE, description: 'No membership yet' }),
    start,
    h(LinkDialog, { link, onClose: () => setLink(null) }),
    h(PortalDialog, { portal, onClose: () => setPortal(null) }),
  );
}

const customerId = await readCustomerId();
if (!customerId) ctx.render(null);
else ctx.render(h(Panel, { customerId }));
