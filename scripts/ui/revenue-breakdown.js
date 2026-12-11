// BW-REVENUE breakdown v1 – "Revenue breakdown" on Statistics → Earnings (Admin and Manager).
//
// Runs in NocoBase's JS block runtime. Everything comes from paymentAdmin:revenue (@parlour/plugin-crm), which
// checks the role and sums the payments on the server with the same money rule as the Payments overview: refunds
// are subtracted once, under the category and method of the payment they return; pending and failed payments are
// not money. Only amounts and counts come back. For other roles the request is refused and the block renders nothing.

const { React } = ctx.libs;
const { Alert, Button, Card, Empty, Input, Segmented, Space, Spin, Table, Tooltip, Typography, theme } = ctx.libs.antd;
const { useCallback, useEffect, useState } = React;
const h = React.createElement;

// Ranges are business dates; the server applies the salon's time zone (system settings) and resolves the presets.
const parse = (ymd) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};
const customError = (start, end) => {
  const ok = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (!ok(start) || !ok(end)) return 'Choose a start date and an end date.';
  if (start > end) return 'The start date must be on or before the end date.';
  if ((parse(end) - parse(start)) / 86400000 > 366) return 'Choose a range of at most one year.';
  return '';
};
const fmtDay = (ymd) => parse(ymd).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const fmtPeriod = (key) =>
  key.length === 7 ? parse(`${key}-01`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : parse(key).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

const PRESETS = [
  { value: 'thisMonth', label: 'This month' },
  { value: 'lastMonth', label: 'Last month' },
  { value: 'last3', label: 'Last 3 months' },
  { value: 'thisYear', label: 'This year' },
  { value: 'custom', label: 'Custom' },
];
const CATEGORY_COLUMNS = [
  ['services', 'Services'],
  ['tips', 'Tips'],
  ['memberships', 'Memberships'],
  ['packages', 'Packages'],
  ['other', 'Other'],
];

function Breakdown() {
  const { token } = theme.useToken();
  const [preset, setPreset] = useState('thisMonth');
  const [custom, setCustom] = useState({ start: '', end: '' });
  const [state, setState] = useState({ loading: true, data: null, error: '', hidden: false });
  const [showTable, setShowTable] = useState(false);

  const rangeError = preset === 'custom' ? customError(custom.start, custom.end) : '';
  const currency = state.data?.currency || 'USD';
  const money = useCallback((c) => new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: 2 }).format((Number(c) || 0) / 100), [currency]);

  const load = useCallback(async () => {
    if (rangeError) return;
    setState((s) => ({ ...s, loading: true, error: '' }));
    try {
      const res = await ctx.api.request({
        url: 'paymentAdmin:revenue',
        method: 'post',
        data: preset === 'custom' ? { start: custom.start, end: custom.end } : { preset },
      });
      setState({ loading: false, data: res?.data?.data || null, error: '', hidden: false });
    } catch (e) {
      const status = e?.response?.status;
      if (status === 403 || status === 401) setState({ loading: false, data: null, error: '', hidden: true });
      else setState({ loading: false, data: null, error: e?.response?.data?.errors?.[0]?.message || 'Could not load the revenue breakdown.', hidden: false });
    }
  }, [preset, custom.start, custom.end, rangeError]);
  useEffect(() => {
    load();
  }, [load]);

  if (state.hidden) return null;
  const d = state.data;
  const t = d?.totals;

  const tile = (label, value, sub, strong) =>
    h(
      'div',
      { key: label, style: { background: strong ? token.colorPrimaryBg : token.colorBgContainer, border: `1px solid ${strong ? token.colorPrimaryBorder : token.colorBorderSecondary}`, borderRadius: token.borderRadiusLG, padding: '12px 14px', minWidth: 0 } },
      h('div', { style: { fontSize: 12, color: token.colorTextSecondary, marginBottom: 4 } }, label),
      h('div', { style: { fontSize: strong ? 24 : 18, fontWeight: 600, lineHeight: 1.2, color: token.colorText, fontVariantNumeric: 'tabular-nums' } }, value),
      sub ? h('div', { style: { fontSize: 12, color: token.colorTextTertiary, marginTop: 4 } }, sub) : null,
    );

  // One ranked list: label, a bar of its share of net revenue (one hue), the net amount and the share.
  const shareList = (title, items, aria) => {
    const rows = items.filter((x) => x.receivedCents || x.refundedCents).sort((a, b) => b.netCents - a.netCents);
    const max = Math.max(1, ...rows.map((x) => Math.max(0, x.netCents)));
    return h(
      'section',
      { 'aria-label': aria, style: { minWidth: 0 } },
      h(Typography.Title, { level: 5, style: { marginTop: 0 } }, title),
      rows.length === 0
        ? h(Typography.Text, { type: 'secondary' }, 'Nothing in this range.')
        : h(
            'ul',
            { style: { listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 10 } },
            rows.map((x) =>
              h(
                'li',
                { key: x.key },
                h(
                  Tooltip,
                  { title: `${x.label}: received ${money(x.receivedCents)} (${x.payments}), refunded ${money(x.refundedCents)} (${x.refunds}), net ${money(x.netCents)}` },
                  h(
                    'div',
                    { tabIndex: 0, 'aria-label': `${x.label}: net ${money(x.netCents)}${x.shareOfNet != null ? `, ${x.shareOfNet}% of net revenue` : ''}; received ${money(x.receivedCents)}, refunded ${money(x.refundedCents)}` },
                    h(
                      'div',
                      { style: { display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 13 } },
                      h('span', { style: { color: token.colorText } }, x.label),
                      h('span', { style: { color: token.colorText, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' } }, money(x.netCents), x.shareOfNet != null ? h('span', { style: { color: token.colorTextTertiary, marginLeft: 6 } }, `${x.shareOfNet}%`) : null),
                    ),
                    h(
                      'div',
                      { style: { height: 8, marginTop: 4, background: token.colorFillTertiary, borderRadius: 4, overflow: 'hidden' } },
                      x.netCents > 0 ? h('div', { style: { width: `${Math.max(1, (x.netCents / max) * 100)}%`, height: '100%', background: token.colorPrimary, borderRadius: 4 } }) : null,
                    ),
                    x.refundedCents ? h('div', { style: { fontSize: 12, color: token.colorTextTertiary, marginTop: 2 } }, `Received ${money(x.receivedCents)} · refunded ${money(x.refundedCents)}`) : null,
                  ),
                ),
              ),
            ),
          ),
    );
  };

  const periodColumns = [
    { title: d?.grouping === 'month' ? 'Month' : 'Day', dataIndex: 'key', key: 'key', render: (v) => fmtPeriod(v) },
    ...CATEGORY_COLUMNS.map(([k, label]) => ({ title: label, key: k, align: 'right', render: (_, r) => (r.byCategory[k] ? money(r.byCategory[k]) : h(Typography.Text, { type: 'secondary' }, '—')) })),
    { title: 'Net', dataIndex: 'netCents', key: 'net', align: 'right', render: (v) => h(Typography.Text, { strong: true }, money(v)) },
  ];

  return h(
    Card,
    { title: 'Revenue breakdown', size: 'small' },
    h(
      Space,
      { wrap: true, style: { marginBottom: 12 } },
      h(Segmented, { options: PRESETS, value: preset, onChange: (v) => setPreset(v), 'aria-label': 'Date range' }),
      preset === 'custom'
        ? h(
            Space,
            { wrap: true },
            h(Input, { type: 'date', 'aria-label': 'Start date', value: custom.start, onChange: (e) => setCustom((c) => ({ ...c, start: e.target.value })), style: { width: 160 } }),
            h(Input, { type: 'date', 'aria-label': 'End date', value: custom.end, onChange: (e) => setCustom((c) => ({ ...c, end: e.target.value })), style: { width: 160 } }),
          )
        : null,
      d && !rangeError ? h(Typography.Text, { type: 'secondary' }, `${fmtDay(d.start)} – ${fmtDay(d.end)}`) : null,
    ),
    rangeError && preset === 'custom' ? h(Alert, { type: 'info', showIcon: true, message: rangeError, style: { marginBottom: 12 } }) : null,
    state.error ? h(Alert, { type: 'error', showIcon: true, message: state.error, action: h(Button, { size: 'small', onClick: load }, 'Retry'), style: { marginBottom: 12 } }) : null,
    h(
      Spin,
      { spinning: state.loading && !rangeError },
      !t
        ? h('div', { style: { minHeight: 120 } })
        : t.payments === 0 && t.refunds === 0
          ? h(Empty, { description: 'No payments or refunds in this range.' })
          : h(
              'div',
              null,
              h(
                'div',
                { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, marginBottom: 16 } },
                tile('Net revenue', money(t.netCents), 'Received minus refunds', true),
                tile('Received', money(t.receivedCents), `${t.payments} payment${t.payments === 1 ? '' : 's'}`),
                tile('Refunded', money(t.refundedCents), `${t.refunds} refund${t.refunds === 1 ? '' : 's'}`),
                tile('Stripe fees', money(t.feesCents), t.feesMissing ? `${t.feesMissing} fee${t.feesMissing === 1 ? '' : 's'} not known yet` : 'Card payments online'),
                tile('Net after Stripe fees', money(t.netAfterFeesCents), null),
              ),
              h(
                'div',
                { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 24 } },
                shareList('By category', d.categories, 'Net revenue by category'),
                shareList('By payment method', d.methods, 'Net revenue by payment method'),
              ),
              h(
                'div',
                { style: { marginTop: 16 } },
                h(Button, { type: 'link', style: { paddingLeft: 0 }, onClick: () => setShowTable((v) => !v), 'aria-expanded': showTable }, showTable ? `Hide the ${d.grouping === 'month' ? 'monthly' : 'daily'} table` : `Show net revenue by ${d.grouping === 'month' ? 'month' : 'day'}`),
                showTable
                  ? h(Table, { size: 'small', rowKey: 'key', columns: periodColumns, dataSource: d.periods, pagination: d.periods.length > 31 ? { pageSize: 31 } : false, scroll: { x: 640 } })
                  : null,
              ),
              h(Typography.Paragraph, { type: 'secondary', style: { fontSize: 12, marginTop: 8, marginBottom: 0 } }, 'Refunds are subtracted under the category and payment method of the payment they return. Pending and failed payments are not counted.'),
            ),
    ),
  );
}

ctx.render(h(Breakdown));
