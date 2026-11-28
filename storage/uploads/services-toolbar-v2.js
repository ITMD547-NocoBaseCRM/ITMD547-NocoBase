
const CFG = {"collection":"services","table":"gelpavzis6h","noun":"Services","search":{"fields":["name","description"],"placeholder":"Search name or description"},"selects":[{"field":"serviceCategoryId","placeholder":"All categories","rel":{"collection":"serviceCategories","label":["name"]},"also":"listedInCategories.id"},{"field":"serviceType","placeholder":"All types","options":[["service","Service"],["membership","Membership"],["package","Package"],["promotion","Promotion"]]},{"field":"active","placeholder":"All statuses","options":[[true,"Active"],[false,"Inactive"]]}],"kpis":[{"label":"Active","select":"active","value":true,"color":"#16a34a"},{"label":"Inactive","select":"active","value":false,"color":"#dc2626"}],"columns":[{"key":"name","label":"Name"},{"key":"serviceCategory.name","label":"Category","rel":{"collection":"serviceCategories","label":["name"]}},{"key":"serviceType","label":"Type"},{"key":"price","label":"Price"},{"key":"durationMinutes","label":"Duration (min)"},{"key":"packagePrice","label":"Package price"},{"key":"packageSessions","label":"Sessions in package"},{"key":"availableDays","label":"Bookable days"},{"key":"description","label":"Description"},{"key":"active","label":"Active"}]};
let CAN_IMPORT = true;
try {
  const __acl = ctx.acl;
  if (__acl && typeof __acl.aclCheck === 'function') {
    const __ok = await __acl.aclCheck({ dataSourceKey: 'main', resourceName: CFG.collection, actionName: 'create' });
    CAN_IMPORT = !!__ok;
  }
} catch (e) { CAN_IMPORT = true; }

const React = ctx.React; const antd = ctx.antd; const dayjs = ctx.dayjs;
const { useState, useEffect, useRef, useMemo } = React;
const { Input, Select, DatePicker, Button, Space, Upload, message, Tooltip } = antd;
const h = React.createElement;
const GROUP = 'toolbar-' + CFG.table;
const clean = (s) => String(s ?? '').replace(/^\{\{\s*t\(\s*["'](.*)["']\s*\)\s*\}\}$/, '$1');
const getTable = () => ctx.engine.getModel(CFG.table);
const req = async (url, params) => (await ctx.api.request({ url, params })).data;
const getPath = (o, p) => p.split('.').reduce((a, k) => (a == null ? a : a[k]), o);

function buildFilter(st, skipSelect) {
  const and = [];
  const q = (st.q || '').trim();
  if (q && CFG.search) and.push({ $or: CFG.search.fields.map((f) => ({ [f]: { $includes: q } })) });
  (CFG.selects || []).forEach((s) => {
    const v = st.sel[s.field];
    if (skipSelect && skipSelect === s.field) return;
    if (v !== undefined && v !== null && v !== '') and.push(s.also ? { $or: [{ [s.field]: { $eq: v } }, { [s.also]: { $eq: v } }] } : { [s.field]: { $eq: v } }); // also: services listed in several categories
  });
  if (CFG.dateRange && st.range && st.range[0] && st.range[1]) {
    const f = CFG.dateRange.field;
    if (CFG.dateRange.dateOnly) and.push({ [f]: { $gte: st.range[0].format('YYYY-MM-DD') } }, { [f]: { $lte: st.range[1].format('YYYY-MM-DD') } });
    else and.push({ [f]: { $gte: st.range[0].startOf('day').toISOString() } }, { [f]: { $lte: st.range[1].endOf('day').toISOString() } });
  }
  return and.length ? { $and: and } : {};
}
const merge = (a, b) => { const x = [a, b].filter((f) => f && Object.keys(f).length); return x.length ? { $and: x } : {}; };

function parseCSV(text) {
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.filter((r) => r.some((v) => String(v).trim() !== ''));
}
const csvCell = (v) => { const s = v == null ? '' : String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };

function Toolbar() {
  const [meta, setMeta] = useState({ fields: {} });
  const [relOpts, setRelOpts] = useState({});
  const [st, setSt] = useState({ q: '', sel: {}, range: null });
  const [counts, setCounts] = useState({});
  const [busy, setBusy] = useState(false);
  const timer = useRef(); const dlRef = useRef();

  useEffect(() => { (async () => {
    const coll = ctx.dataSourceManager.getDataSource('main').collectionManager.getCollection(CFG.collection); const c = { data: { fields: (coll ? coll.getFields() : []).map((f) => ({ name: f.name, interface: f.interface, enum: f.enum || (f.options && f.options.enum), uiSchema: f.uiSchema || (f.options && f.options.uiSchema) })) } };
    const fields = {}; (c.data.fields || []).forEach((f) => { fields[f.name] = f; });
    setMeta({ fields });
    const ro = {};
    for (const s of [...(CFG.selects || []), ...(CFG.columns || []).filter((c) => c.rel).map((c) => ({ rel: c.rel }))]) {
      if (!s.rel || ro[s.rel.collection]) continue;
      const r = await req(s.rel.collection + ':list', { paginate: false });
      ro[s.rel.collection] = (r.data || []).map((x) => ({ value: x.id, label: s.rel.label.map((k) => x[k]).filter(Boolean).join(' ') || String(x.id), raw: x }));
    }
    setRelOpts(ro);
  })().catch((e) => console.error(e)); }, []);

  const enumOpts = (field) => (meta.fields[field]?.enum || meta.fields[field]?.uiSchema?.enum || []).map((e) => ({ value: e.value, label: clean(e.label) }));
  const selOptions = (s) => s.rel ? (relOpts[s.rel.collection] || []).map(({ value, label }) => ({ value, label })) : s.options ? s.options.map(([value, label]) => ({ value, label })) : enumOpts(s.field);

  // BW-METRIC-CARDS v1: card counts skip the card's own field, so switching cards only needs the new total.
  const countSeq = useRef(0); const lastKpiKey = useRef(null);
  const refreshCounts = async (state) => {
    const seq = ++countSeq.current;
    const kpiKey = JSON.stringify({ ...state, sel: Object.fromEntries(Object.entries(state.sel || {}).filter(([s]) => !(CFG.kpis || []).some((k) => k.select === s))) });
    const kpiSame = kpiKey === lastKpiKey.current;
    const base = buildFilter(state);
    const out = {};
    const jobs = [req(CFG.collection + ':list', { pageSize: 1, filter: base }).then((r) => { out.__view = r.meta?.count ?? 0; })];
    if (!kpiSame) for (const k of CFG.kpis || []) {
      const f = merge(buildFilter(state, k.select), { [k.select]: { $eq: k.value } });
      jobs.push(req(CFG.collection + ':list', { pageSize: 1, filter: f }).then((r) => { out[k.label] = r.meta?.count ?? 0; }));
    }
    await Promise.all(jobs);
    if (seq !== countSeq.current) return;
    lastKpiKey.current = kpiKey;
    setCounts((prev) => (kpiSame ? { ...prev, ...out } : out));
  };

  const apply = async (state) => {
    const t = getTable(); const f = buildFilter(state);
    if (t?.resource) {
      if (Object.keys(f).length) t.resource.addFilterGroup(GROUP, f); else t.resource.removeFilterGroup(GROUP);
      t.resource.setPage(1); await t.resource.refresh();
    }
    refreshCounts(state).catch(() => {});
  };
  useEffect(() => { refreshCounts(st).catch(() => {}); }, []);

  const update = (patch, debounce) => {
    const next = { ...st, ...patch, sel: { ...st.sel, ...(patch.sel || {}) } };
    setSt(next);
    clearTimeout(timer.current);
    if (debounce) timer.current = setTimeout(() => apply(next), 350); else apply(next);
  };
  const clearAll = () => { const n = { q: '', sel: {}, range: null }; setSt(n); apply(n); };

  const fmt = (col, v) => {
    if (v == null) return '';
    const f = meta.fields[col.key.split('.')[0]];
    if (col.key.includes('.')) return v;
    if (f?.interface === 'select') { const o = enumOpts(col.key).find((e) => e.value === v); return o ? o.label : v; }
    if (f?.interface === 'datetime' || f?.interface === 'createdAt' || f?.interface === 'updatedAt') return dayjs(v).format('YYYY-MM-DD HH:mm');
    if (f?.interface === 'checkbox') return v ? 'Yes' : 'No';
    return v;
  };

  const exportCSV = async () => {
    setBusy(true);
    try {
      const appends = [...new Set(CFG.columns.filter((c) => c.key.includes('.')).map((c) => c.key.split('.')[0]))];
      const r = await req(CFG.collection + ':list', { paginate: false, filter: buildFilter(st), appends, sort: CFG.sort || ['-createdAt'] });
      const rows = r.data || [];
      const lines = [CFG.columns.map((c) => csvCell(c.label)).join(',')];
      rows.forEach((row) => lines.push(CFG.columns.map((c) => csvCell(fmt(c, c.rel ? (getPath(row, c.key.split('.')[0]) ? c.rel.label.map((k) => getPath(row, c.key.split('.')[0])[k]).filter(Boolean).join(' ') : '') : getPath(row, c.key)))).join(',')));
      const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = dlRef.current; a.href = url; a.download = CFG.collection + '-' + dayjs().format('YYYY-MM-DD') + '.csv'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 2000);
      message.success('Exported ' + rows.length + ' rows');
    } catch (e) { message.error('Export failed: ' + (e?.message || e)); } finally { setBusy(false); }
  };

  const toValue = (col, raw) => {
    const s = String(raw ?? '').trim(); if (s === '') return undefined;
    if (col.rel) {
      const opts = relOpts[col.rel.collection] || []; const low = s.toLowerCase();
      const hit = opts.find((o) => o.label.toLowerCase() === low) || opts.find((o) => String(o.raw[col.rel.label[0]] || '').toLowerCase() === low) || opts.find((o) => String(o.value) === s);
      if (!hit) throw new Error(col.label + ' "' + s + '" not found');
      return { id: hit.value };
    }
    const f = meta.fields[col.key];
    if (f?.interface === 'select') { const o = enumOpts(col.key).find((e) => e.label.toLowerCase() === s.toLowerCase() || String(e.value).toLowerCase() === s.toLowerCase()); if (!o) throw new Error(col.label + ' "' + s + '" is not a valid option'); return o.value; }
    if (f?.interface === 'checkbox') return /^(yes|true|1|y)$/i.test(s);
    if (f?.interface === 'number' || f?.interface === 'integer') { const n = Number(s); if (Number.isNaN(n)) throw new Error(col.label + ' "' + s + '" is not a number'); return n; }
    if (f?.interface === 'dateOnly') { const d = dayjs(s); if (!d.isValid()) throw new Error(col.label + ' "' + s + '" is not a date'); return d.format('YYYY-MM-DD'); }
    if (f?.interface === 'datetime') { const d = dayjs(s); if (!d.isValid()) throw new Error(col.label + ' "' + s + '" is not a date/time'); return d.toISOString(); }
    return s;
  };

  const importCSV = async (file) => {
    setBusy(true);
    try {
      const text = await file.text();
      const rows = parseCSV(text.replace(/^﻿/, ''));
      if (rows.length < 2) { message.warning('The CSV has no data rows'); return false; }
      const header = rows[0].map((x) => x.trim().toLowerCase());
      const cols = header.map((hd) => CFG.columns.find((c) => !c.readOnly && (c.label.toLowerCase() === hd || c.key.toLowerCase() === hd || c.key.split('.')[0].toLowerCase() === hd)) || null);
      if (!cols.some(Boolean)) { message.error('No CSV columns match this table. Export a CSV first to see the expected headers.'); return false; }
      let ok = 0; const errs = [];
      for (let i = 1; i < rows.length; i++) {
        try {
          const values = {};
          cols.forEach((c, j) => { if (!c) return; const v = toValue(c, rows[i][j]); if (v !== undefined) values[c.rel ? c.key.split('.')[0] : c.key] = v; });
          await ctx.api.request({ url: CFG.collection + ':create', method: 'post', data: values });
          ok++;
        } catch (e) { errs.push('Row ' + (i + 1) + ': ' + (e?.response?.data?.errors?.[0]?.message || e?.message || e)); }
      }
      const t = getTable(); if (t?.resource) await t.resource.refresh();
      refreshCounts(st).catch(() => {});
      if (errs.length) antd.Modal.warning({ title: 'Imported ' + ok + ' of ' + (rows.length - 1) + ' rows', width: 560, content: h('div', { style: { maxHeight: 300, overflow: 'auto', whiteSpace: 'pre-wrap', fontSize: 12 } }, errs.join('\n')) });
      else message.success('Imported ' + ok + ' rows');
    } catch (e) { message.error('Import failed: ' + (e?.message || e)); } finally { setBusy(false); }
    return false;
  };

  const tile = (label, value, color, active, onClick) => h('div', { key: label, onClick, style: { flex: '1 1 100px', minWidth: 96, border: '1px solid ' + (active ? '#94a3b8' : '#e5e7eb'), background: active ? '#f5f5f5' : '#fff', borderRadius: 8, padding: '10px 14px', cursor: onClick ? 'pointer' : 'default' } },
    h('div', { style: { fontSize: 12, color: '#6b7280' } }, label),
    h('div', { style: { fontSize: 20, fontWeight: 600, color: color || '#111827', marginTop: 2 } }, value ?? '–'));

  // BW-METRIC-CARDS v1 – the cards are keyboard-accessible toggle buttons that work as quick filters:
  // click a card to filter, click it again (or Total, or "Clear metric filter") to clear; another card replaces it.
  const KPI_CSS = '.bw-kpis{display:grid;grid-template-columns:repeat(var(--bw-cols,4),minmax(0,1fr));gap:10px}'
    + '.bw-kpi{all:unset;box-sizing:border-box;display:block;min-width:0;min-height:64px;cursor:pointer;border:1px solid #e5e7eb;border-radius:10px;padding:10px 14px;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.03);transition:border-color .15s,box-shadow .15s,background .15s}'
    + '.bw-kpi:hover{border-color:#cbb5a6}.bw-kpi:focus-visible{outline:2px solid #9a5b3f;outline-offset:2px}'
    + '.bw-kpi[aria-pressed="true"]{border-color:#9a5b3f;background:#fbf4ee;box-shadow:0 0 0 1px #9a5b3f inset}'
    + '.bw-kpi-label{display:block;color:#6b7280;font-size:12px;margin-bottom:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}'
    + '.bw-kpi-value{display:block;font-size:22px;line-height:1.25;font-weight:700}'
    + '.bw-kpi-head{display:flex;justify-content:space-between;align-items:center;gap:8px;min-height:24px;margin-bottom:6px;font-size:12px;color:#6b7280}'
    + '.bw-kpi-clear{all:unset;cursor:pointer;color:#9a5b3f;font-size:12px;border-radius:4px;padding:0 2px}.bw-kpi-clear:hover{text-decoration:underline}.bw-kpi-clear:focus-visible{outline:2px solid #9a5b3f;outline-offset:2px}'
    + '@media (max-width:1023px){.bw-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}'
    + '@media (max-width:767px){.bw-kpis{gap:8px}.bw-kpi{min-height:56px;padding:8px 10px;border-radius:8px}.bw-kpi-label{font-size:11px}.bw-kpi-value{font-size:18px}}'
    // BW-METRIC-CARDS v1.2: also size by the space actually available (e.g. the mobile preview frame on a desktop screen).
    + ':has(> .bw-kpis){container-type:inline-size}@container (max-width:600px){.bw-kpis{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.bw-kpi{min-height:56px;padding:8px 10px;border-radius:8px}.bw-kpi-label{font-size:11px}.bw-kpi-value{font-size:18px}}';
  const KPI_SELECTS = [...new Set((CFG.kpis || []).map((k) => k.select))];
  const kpiClear = { sel: Object.fromEntries(KPI_SELECTS.map((s) => [s, undefined])) };
  const kpiDefs = [
    ...(CFG.kpis || []).map((k) => ({ id: k.select + ':' + k.value, label: k.label, value: counts[k.label], color: k.color, on: st.sel[k.select] === k.value, patch: { ...kpiClear, sel: { ...kpiClear.sel, [k.select]: k.value } } })),
  ];
  const kpiOn = kpiDefs.filter((d) => d.on);
  kpiDefs.unshift({ id: '__total', label: 'Total', value: counts.__view, color: null, on: !kpiOn.length, total: true });
  const kpiCard = (d) => {
    const shown = d.value === undefined || d.value === null ? '…' : d.value;
    const interactive = kpiDefs.length > 1;
    const title = d.total ? 'Show all (clear the card filter)' : (d.on ? 'Showing ' + d.label + ' – click again to show all' : 'Show only ' + d.label);
    return h(interactive ? 'button' : 'div', { key: d.id, type: interactive ? 'button' : undefined, className: 'bw-kpi', 'aria-pressed': interactive ? (d.on ? 'true' : 'false') : undefined, title: interactive ? title : undefined, style: interactive ? undefined : { cursor: 'default' },
      onClick: interactive ? () => update(d.total || d.on ? kpiClear : d.patch) : undefined },
      h('span', { className: 'bw-kpi-label' }, d.label),
      h('span', { className: 'bw-kpi-value', style: { color: d.color || '#111827' } }, shown));
  };
  const kpiRow = h('div', { key: 'kpis', style: { paddingBottom: 14, borderBottom: '1px solid #f0f0f0', marginBottom: 14 } },
    h('style', null, KPI_CSS),
    kpiDefs.length > 1 ? h('div', { className: 'bw-kpi-head' },
      h('span', { 'aria-live': 'polite' }, kpiOn.length ? 'Showing: ' + kpiOn.map((d) => d.label).join(' + ') : 'Overview'),
      kpiOn.length ? h('button', { type: 'button', className: 'bw-kpi-clear', onClick: () => update(kpiClear) }, 'Clear metric filter') : null) : null,
    h('div', { className: 'bw-kpis', role: 'group', 'aria-label': 'Quick filters', style: { '--bw-cols': kpiDefs.length >= 3 ? kpiDefs.length : 4 } }, kpiDefs.map(kpiCard)));

  const filters = h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' } },
    CFG.search && h(Input, { key: 'q', allowClear: true, placeholder: CFG.search.placeholder || 'Search', value: st.q, onChange: (e) => update({ q: e.target.value }, true), style: { flex: '2 1 240px', minWidth: 200 }, prefix: h('span', { style: { color: '#9ca3af' } }, '⌕') }),
    ...(CFG.selects || []).map((s) => h(Select, { key: s.field, allowClear: true, showSearch: true, optionFilterProp: 'label', placeholder: s.placeholder, value: st.sel[s.field], options: selOptions(s), onChange: (v) => update({ sel: { [s.field]: v } }), style: { flex: '1 1 170px', minWidth: 150 } })),
    CFG.dateRange && h('span', { key: 'dr', style: { display: 'inline-flex', alignItems: 'center', gap: 6, flex: '1 1 300px' } },
      h('span', { style: { fontSize: 12, color: '#6b7280', whiteSpace: 'nowrap' } }, CFG.dateRange.label),
      h(DatePicker.RangePicker, { value: st.range, onChange: (v) => update({ range: v }), style: { flex: 1 } })),
    h(Space, { key: 'btns', wrap: true, style: { marginLeft: 'auto' } },
      h(Button, { onClick: clearAll }, 'Clear'),
      CAN_IMPORT ? h(Upload, { accept: '.csv,text/csv', showUploadList: false, beforeUpload: importCSV }, h(Tooltip, { title: 'Headers must match the exported CSV' }, h(Button, { loading: busy }, 'Import CSV'))) : null,
      h(Button, { onClick: exportCSV, loading: busy }, 'Export CSV')));

  return h('div', { style: { background: '#fff', border: '1px solid #f0f0f0', borderRadius: 8, padding: 16 } }, kpiRow, filters, h('a', { ref: dlRef, style: { display: 'none' } }));
}
const CRM_MOBILE_CSS = "\n/* crm-mobile-css v1 — phones & tablets only; desktop (>1024px) untouched */\n@media (max-width: 1024px) {\n  .ant-drawer-left .ant-drawer-content-wrapper { width: min(300px, 85vw) !important; }\n  .ant-drawer-left .ant-layout-sider, .ant-drawer-left .ant-layout-sider-children { width: 100% !important; max-width: none !important; min-width: 0 !important; flex: 1 1 auto !important; }\n  .ant-drawer-left .ant-menu-title-content, .ant-drawer-left .ant-pro-base-menu-inline-item-title { white-space: normal !important; overflow: visible !important; text-overflow: clip !important; line-height: 1.3; }\n  .ant-drawer-left .ant-menu-item { height: auto !important; min-height: 44px; padding-top: 8px !important; padding-bottom: 8px !important; }\n  .rbc-calendar { overflow-x: auto; -webkit-overflow-scrolling: touch; }\n  .rbc-time-view, .rbc-month-view, .rbc-agenda-view { min-width: 680px; }\n  .ant-table-content, .ant-table-body { -webkit-overflow-scrolling: touch; }\n  .ant-modal { max-width: calc(100vw - 16px) !important; }\n  .ant-modal-body { max-height: calc(100vh - 180px); overflow-y: auto; }\n  .ant-drawer-content-wrapper { max-width: 100vw !important; }\n  .ant-drawer-body { overflow-y: auto; -webkit-overflow-scrolling: touch; }\n}\n@media (max-width: 767px) {\n  html, body, .nb-subpages-slot-without-header-and-side > div > div { overflow-x: hidden !important; }\n  .ant-table-thead > tr > th, .ant-table-tbody > tr > td { padding: 8px 8px !important; }\n  .ant-table-tbody > tr > td a, .ant-table-tbody > tr > td .ant-btn-link { display: inline-block; padding: 6px 2px; }\n  .ant-btn:not(.ant-btn-sm):not(.ant-btn-link):not(.ant-btn-text) { min-height: 40px; }\n  .ant-btn-icon-only:not(.ant-btn-sm) { min-width: 40px; }\n  .ant-input, .ant-input-affix-wrapper, .ant-picker:not(.ant-picker-range), .ant-input-number { min-height: 40px; }\n  .ant-select-single:not(.ant-select-sm) { height: auto !important; min-height: 40px; }\n  .ant-select-single:not(.ant-select-sm) .ant-select-selector { min-height: 40px !important; height: auto !important; align-items: center; }\n  .ant-input-affix-wrapper .ant-input, .ant-picker .ant-picker-input input { min-height: 0 !important; }\n  .ant-select-multiple .ant-select-selector { min-height: 40px; }\n  input, textarea, select, .ant-select-selection-search-input { font-size: 16px !important; }\n  .ant-picker-range { width: 100%; min-width: 0; min-height: 40px; }\n  .ant-picker-dropdown .ant-picker-panels { flex-direction: column !important; }\n  .ant-picker-dropdown { max-width: calc(100vw - 8px); }\n  .ant-picker-dropdown .ant-picker-panel-container { overflow: auto; max-height: 80vh; }\n  .ant-form-item-label > label { white-space: normal; height: auto; }\n  .ant-form-item-explain, .ant-form-item-extra { overflow-wrap: anywhere; }\n  .ant-form-item-control-input-content, .ant-descriptions-item-content { overflow-wrap: anywhere; word-break: break-word; min-width: 0; }\n  .ant-card-head-title { white-space: normal; }\n  .rbc-event-label, .rbc-event-content { font-size: 11px; }\n  .rbc-toolbar { flex-wrap: wrap; gap: 6px; }\n  .ant-tabs-nav { margin-bottom: 8px !important; }\n  .ant-space-horizontal.ant-space-align-center, .ant-pro-page-container-extra { flex-wrap: wrap; }\n}\n";
ctx.render(h(React.Fragment, null, h('style', { id: 'crm-mobile-css' }, CRM_MOBILE_CSS), h(Toolbar)));
