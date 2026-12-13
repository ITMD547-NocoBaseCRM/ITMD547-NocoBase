import { Alert, Button, Card, Descriptions, Input, InputNumber, Radio, Select, Space, Spin, Switch, Table, Tag, Typography, message } from 'antd';
import React, { useEffect, useState } from 'react';

/**
 * Settings → Payment Settings (Admin and Manager). Business payment policy only: Stripe keys live in the server
 * environment and are never shown or edited here (the page only says whether Stripe is configured, and in which
 * mode). Nothing is pre-filled with a business decision: deposits stay off until an approved amount is entered.
 */

type Api = { request: (o: any) => Promise<any> };
type Settings = {
  onlinePaymentsEnabled: boolean; allowPayInFull: boolean; allowDeposit: boolean; allowPayAtStudio: boolean;
  depositType: 'none' | 'fixed' | 'percent'; depositFixedCents: number | null; depositPercentBasisPoints: number | null;
  depositMinCents: number | null; depositMaxCents: number | null; reservationMinutes: number; paymentLinksEnabled: boolean; cashEnabled: boolean;
  currency: string; policyText: string;
};
type Provider = { configured: boolean; mode: 'test' | 'live' | null; sdkInstalled: boolean; terminal: boolean; problems: string[] };

const toDollars = (c: number | null) => (c === null || c === undefined ? null : c / 100);
const toCents = (d: number | null) => (d === null || d === undefined ? null : Math.round(d * 100));
const errText = (e: any) => e?.response?.data?.errors?.[0]?.message || e?.message || 'Something went wrong.';

export function PaymentSettingsPage({ api }: { api: Api }) {
  const [data, setData] = useState<{ settings: Settings; provider: Provider } | null>(null);
  const [form, setForm] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const call = async (action: string, values?: any) => (await api.request({ url: `paymentAdmin:${action}`, method: 'post', data: values || {}, skipNotify: true }))?.data?.data;

  useEffect(() => {
    call('getSettings').then((d) => { setData(d); setForm(d.settings); }).catch((e) => setError(errText(e)));
  }, []);

  if (error && !data) return <Alert type="info" showIcon message="Payment Settings" description={error} />;
  if (!data || !form) return <Spin />;
  const set = (patch: Partial<Settings>) => setForm({ ...form, ...patch });
  const dirty = JSON.stringify(form) !== JSON.stringify(data.settings);
  const p = data.provider;
  const webhookUrl = `${window.location.origin}/api/stripe/webhook`;

  const save = async () => {
    setSaving(true);
    try {
      const d = await call('updateSettings', form);
      setData(d);
      setForm(d.settings);
      message.success('Payment settings saved.');
    } catch (e) {
      message.error(errText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Space direction="vertical" style={{ width: '100%' }} size="middle">
      <Card size="small" title="Stripe connection">
        <Descriptions size="small" column={1}>
          <Descriptions.Item label="Status">
            {p.configured ? <Tag color="green">Connected</Tag> : <Tag color="red">Not configured</Tag>}
            {p.mode && <Tag color={p.mode === 'live' ? 'volcano' : 'blue'}>{p.mode === 'live' ? 'Live mode' : 'Test mode'}</Tag>}
          </Descriptions.Item>
          <Descriptions.Item label="Webhook URL">
            <Typography.Text code copyable>{webhookUrl}</Typography.Text>
          </Descriptions.Item>
        </Descriptions>
        {p.problems.map((x, i) => <Alert key={i} type="warning" showIcon style={{ marginTop: 8 }} message={x} />)}
        <Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0 }}>
          Stripe keys are set on the server (environment variables), never on this page. See docs/payments.md.
        </Typography.Paragraph>
      </Card>

      <Card size="small" title="Online booking" extra={<Button type="primary" disabled={!dirty} loading={saving} onClick={save}>Save</Button>}>
        <Space direction="vertical" style={{ width: '100%' }}>
          <Space><Switch checked={form.onlinePaymentsEnabled} onChange={(v) => set({ onlinePaymentsEnabled: v })} aria-label="Online payments" disabled={!p.configured && !form.onlinePaymentsEnabled} />Accept online payments (Stripe Checkout)</Space>
          <Typography.Text strong>Options offered to customers</Typography.Text>
          <Space wrap>
            <Space><Switch checked={form.allowPayInFull} onChange={(v) => set({ allowPayInFull: v })} aria-label="Pay in full" />Pay in full</Space>
            <Space><Switch checked={form.allowDeposit} onChange={(v) => set({ allowDeposit: v })} aria-label="Deposit" />Deposit</Space>
            <Space><Switch checked={form.allowPayAtStudio} onChange={(v) => set({ allowPayAtStudio: v })} aria-label="Pay at the studio" />Pay at the studio</Space>
          </Space>
          <Typography.Text strong>Deposit amount</Typography.Text>
          <Radio.Group value={form.depositType} onChange={(e) => set({ depositType: e.target.value })}>
            <Radio value="none">Not set (deposit option hidden)</Radio>
            <Radio value="fixed">Fixed amount</Radio>
            <Radio value="percent">Percentage of the total</Radio>
          </Radio.Group>
          {form.depositType === 'fixed' && (
            <InputNumber prefix="$" min={0.5} step={1} precision={2} value={toDollars(form.depositFixedCents)} onChange={(v) => set({ depositFixedCents: toCents(v as number | null) })} aria-label="Fixed deposit" />
          )}
          {form.depositType === 'percent' && (
            <InputNumber suffix="%" min={1} max={99} step={1} value={form.depositPercentBasisPoints ? form.depositPercentBasisPoints / 100 : null} onChange={(v) => set({ depositPercentBasisPoints: v ? Math.round(Number(v) * 100) : null })} aria-label="Deposit percentage" />
          )}
          {form.depositType !== 'none' && (
            <Space wrap>
              <span>Minimum</span><InputNumber prefix="$" min={0} precision={2} value={toDollars(form.depositMinCents)} onChange={(v) => set({ depositMinCents: toCents(v as number | null) })} aria-label="Minimum deposit" />
              <span>Maximum</span><InputNumber prefix="$" min={0.5} precision={2} value={toDollars(form.depositMaxCents)} onChange={(v) => set({ depositMaxCents: toCents(v as number | null) })} aria-label="Maximum deposit" />
            </Space>
          )}
          <Typography.Text type="secondary">A deposit is never more than the appointment total; a deposit equal to the total is offered as “pay in full”.</Typography.Text>
          <Space>
            <span>Hold the time while the customer pays for</span>
            <InputNumber min={30} max={1440} value={form.reservationMinutes} onChange={(v) => set({ reservationMinutes: Number(v) || 30 })} aria-label="Hold minutes" />
            <span>minutes (Stripe minimum: 30)</span>
          </Space>
          <Typography.Text strong>Payment and refund policy shown before payment</Typography.Text>
          <Input.TextArea rows={4} maxLength={4000} value={form.policyText} onChange={(e) => set({ policyText: e.target.value })} placeholder="Only approved policy text. Leave empty if none." />
          <Alert type="info" showIcon message="Paid cancellations are reviewed by Admin / Manager; no refund is issued automatically." />
        </Space>
      </Card>

      <Card size="small" title="At the studio" extra={<Button type="primary" disabled={!dirty} loading={saving} onClick={save}>Save</Button>}>
        <Space direction="vertical">
          <Space><Switch checked={form.cashEnabled} onChange={(v) => set({ cashEnabled: v })} aria-label="Cash" />Record cash payments</Space>
          <Space><Switch checked={form.paymentLinksEnabled} onChange={(v) => set({ paymentLinksEnabled: v })} aria-label="Payment links" />Send payment links (needs online payments)</Space>
          <Typography.Text type="secondary">In-person card readers (Stripe Terminal) are not set up{p.terminal ? '' : ': no Terminal location is configured'}.</Typography.Text>
        </Space>
      </Card>

      <PackagesCard api={api} />

      <CardReadersCard api={api} />
    </Space>
  );
}

type PackageRow = { id: string; name: string; priceCents: number; sessions: number; active: boolean; validityMonths: number | null; creditServiceIds: string[]; sellable: boolean; problems: string[] };
type ServiceOption = { id: string; name: string; priceCents: number | null };

/**
 * Package setup (Admin / Manager): which services a package's credits can be used for, and how long credits stay
 * valid. A package can't be sold until its services are chosen. Prices and sessions come from the package itself.
 */
function PackagesCard({ api }: { api: Api }) {
  const [data, setData] = useState<{ packages: PackageRow[]; services: ServiceOption[] } | null>(null);
  const [drafts, setDrafts] = useState<Record<string, { creditServiceIds: string[]; validityMonths: number | null }>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const call = async (action: string, values?: any) => (await api.request({ url: `packageCredits:${action}`, method: 'post', data: values || {}, skipNotify: true }))?.data?.data;

  const load = async () => {
    try {
      setData(await call('setup'));
    } catch (e) {
      setError(errText(e));
    }
  };
  useEffect(() => {
    load();
  }, []);

  if (error) return <Alert type="error" showIcon message="Packages could not be loaded" description={error} />;
  if (!data) return <Spin />;
  const draft = (r: PackageRow) => drafts[r.id] || { creditServiceIds: r.creditServiceIds, validityMonths: r.validityMonths };
  const changed = (r: PackageRow) => !!drafts[r.id] && (JSON.stringify(drafts[r.id].creditServiceIds) !== JSON.stringify(r.creditServiceIds) || drafts[r.id].validityMonths !== r.validityMonths);
  const save = async (r: PackageRow) => {
    setSaving(r.id);
    try {
      const d = draft(r);
      setData(await call('updateSetup', { packageId: r.id, creditServiceIds: d.creditServiceIds, validityMonths: d.validityMonths }));
      setDrafts((x) => {
        const { [r.id]: _, ...rest } = x;
        return rest;
      });
      message.success(`${r.name} saved.`);
    } catch (e) {
      message.error(errText(e));
    } finally {
      setSaving(null);
    }
  };

  return (
    <Card size="small" title="Packages">
      <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
        For each package, choose the services its credits can be used for and how long credits stay valid after purchase (empty = never). A package can be sold
        once its services are chosen. Price and number of sessions come from the package in Services.
      </Typography.Paragraph>
      <Table<PackageRow>
        rowKey="id"
        size="small"
        pagination={false}
        dataSource={data.packages}
        columns={[
          {
            title: 'Package',
            key: 'name',
            render: (_, r) => (
              <Space direction="vertical" size={0}>
                <span>{r.name}{!r.active ? <Tag style={{ marginLeft: 6 }}>Inactive</Tag> : null}</span>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>${(r.priceCents / 100).toFixed(2)} · {r.sessions} sessions</Typography.Text>
              </Space>
            ),
          },
          {
            title: 'Credits can be used for',
            key: 'services',
            render: (_, r) => (
              <Select
                mode="multiple"
                showSearch
                optionFilterProp="label"
                placeholder="Choose services"
                style={{ minWidth: 280, width: '100%' }}
                aria-label={`Services for ${r.name}`}
                value={draft(r).creditServiceIds}
                onChange={(v) => setDrafts((x) => ({ ...x, [r.id]: { ...draft(r), creditServiceIds: v } }))}
                options={data.services.map((s) => ({ value: s.id, label: s.priceCents === null ? s.name : `${s.name} ($${(s.priceCents / 100).toFixed(2)})` }))}
              />
            ),
          },
          {
            title: 'Valid for',
            key: 'validity',
            width: 160,
            render: (_, r) => (
              <InputNumber
                min={1}
                max={120}
                precision={0}
                placeholder="Never"
                addonAfter="months"
                aria-label={`Validity for ${r.name}`}
                value={draft(r).validityMonths}
                onChange={(v) => setDrafts((x) => ({ ...x, [r.id]: { ...draft(r), validityMonths: v === null || v === undefined ? null : Number(v) } }))}
              />
            ),
          },
          {
            title: '',
            key: 'save',
            width: 150,
            render: (_, r) => (
              <Space>
                <Button type="primary" size="small" disabled={!changed(r) || !draft(r).creditServiceIds.length} loading={saving === r.id} onClick={() => save(r)}>Save</Button>
                {r.sellable ? <Tag color="green">Ready</Tag> : <Tag color="orange">Not set up</Tag>}
              </Space>
            ),
          },
        ]}
      />
    </Card>
  );
}

type Reader = { id: string; label: string | null; deviceType: string | null; status: string | null; locationId: string | null; simulated: boolean; action: { status: string | null } | null };
type Location = { id: string; displayName: string; address: { line1: string | null; city: string | null; state: string | null; postalCode: string | null } };
type ReaderSetup = { mode: 'test' | 'live' | null; fixedLocationId: string | null; locations: Location[]; readers: Reader[] };

/**
 * Card readers (Stripe Terminal, Admin / Manager). Readers are registered in Stripe under a location (the salon's
 * address, which Stripe requires). In test mode a simulated reader can be added to try card payments at the desk.
 */
function CardReadersCard({ api }: { api: Api }) {
  const [data, setData] = useState<ReaderSetup | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<null | 'simulated' | 'real'>(null);
  const [form, setForm] = useState({ label: '', registrationCode: '', locationId: '', displayName: '', line1: '', city: '', state: '', postalCode: '' });
  const [saving, setSaving] = useState(false);
  const call = async (action: string, values?: any) => (await api.request({ url: `cardReaders:${action}`, method: 'post', data: values || {}, skipNotify: true }))?.data?.data;
  const load = async () => {
    try {
      const d: ReaderSetup = await call('setup');
      setData(d);
      setForm((f) => ({ ...f, locationId: f.locationId || d.fixedLocationId || d.locations[0]?.id || '' }));
    } catch (e) {
      setError(errText(e));
    }
  };
  useEffect(() => {
    load();
  }, []);

  if (error) return <Alert type="info" showIcon message="Card readers" description={error} />;
  if (!data) return <Spin />;
  const needsLocation = !data.fixedLocationId && !form.locationId;
  const set = (k: keyof typeof form) => (e: any) => setForm({ ...form, [k]: e?.target ? e.target.value : e });
  const add = async () => {
    setSaving(true);
    try {
      await call('addReader', {
        simulated: adding === 'simulated',
        label: form.label,
        registrationCode: form.registrationCode,
        locationId: form.locationId || undefined,
        address: needsLocation ? { displayName: form.displayName, line1: form.line1, city: form.city, state: form.state, postalCode: form.postalCode, country: 'US' } : undefined,
      });
      message.success('Reader added.');
      setAdding(null);
      setForm((f) => ({ ...f, label: '', registrationCode: '' }));
      await load();
    } catch (e) {
      message.error(errText(e));
    } finally {
      setSaving(false);
    }
  };
  const locName = (id: string | null) => data.locations.find((l) => l.id === id)?.displayName || id || '';

  return (
    <Card
      size="small"
      title="Card readers"
      extra={
        <Space>
          {data.mode !== 'live' && <Button onClick={() => setAdding('simulated')}>Add simulated reader</Button>}
          <Button onClick={() => setAdding('real')}>Register a reader</Button>
        </Space>
      }
    >
      <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
        Card readers take card payments at the desk (Admin, Manager and Receptionist, from the appointment's Payments panel). Payments made on a reader are recorded automatically.
        {data.mode !== 'live' && ' In test mode, a simulated reader lets you try it without hardware.'}
      </Typography.Paragraph>
      <Table<Reader>
        size="small"
        rowKey="id"
        pagination={false}
        dataSource={data.readers}
        locale={{ emptyText: 'No card readers yet.' }}
        columns={[
          { title: 'Reader', dataIndex: 'label', key: 'label', render: (v, r) => <Space>{v || r.id}{r.simulated && <Tag color="blue">Simulated</Tag>}</Space> },
          { title: 'Device', dataIndex: 'deviceType', key: 'device' },
          { title: 'Location', dataIndex: 'locationId', key: 'location', render: (v) => locName(v) },
          { title: 'Status', dataIndex: 'status', key: 'status', render: (v) => <Tag color={v === 'online' ? 'green' : 'default'}>{v === 'online' ? 'Online' : 'Offline'}</Tag> },
        ]}
      />
      {adding && (
        <div style={{ marginTop: 12, padding: 12, border: '1px solid #f0f0f0', borderRadius: 8 }}>
          <Typography.Text strong>{adding === 'simulated' ? 'Add a simulated reader (test mode)' : 'Register a reader'}</Typography.Text>
          <Space direction="vertical" style={{ width: '100%', marginTop: 8 }}>
            <Input aria-label="Reader name" placeholder="Name, e.g. Front desk" value={form.label} onChange={set('label')} maxLength={60} />
            {adding === 'real' && (
              <Input aria-label="Registration code" placeholder="Registration code shown on the reader" value={form.registrationCode} onChange={set('registrationCode')} />
            )}
            {!data.fixedLocationId && data.locations.length > 0 && (
              <Select
                aria-label="Location"
                value={form.locationId || undefined}
                onChange={set('locationId')}
                options={data.locations.map((l) => ({ value: l.id, label: `${l.displayName}${l.address.line1 ? ` · ${l.address.line1}, ${l.address.city}` : ''}` }))}
                style={{ width: '100%' }}
              />
            )}
            {needsLocation && (
              <>
                <Typography.Text type="secondary">Stripe needs the salon's address for the reader location (first reader only).</Typography.Text>
                <Input aria-label="Location name" placeholder="Salon name" value={form.displayName} onChange={set('displayName')} />
                <Input aria-label="Street address" placeholder="Street address" value={form.line1} onChange={set('line1')} />
                <Space wrap>
                  <Input aria-label="City" placeholder="City" value={form.city} onChange={set('city')} />
                  <Input aria-label="State" placeholder="State (e.g. IL)" value={form.state} onChange={set('state')} style={{ width: 120 }} />
                  <Input aria-label="ZIP code" placeholder="ZIP code" value={form.postalCode} onChange={set('postalCode')} style={{ width: 120 }} />
                </Space>
              </>
            )}
            <Space>
              <Button type="primary" loading={saving} onClick={add}>{adding === 'simulated' ? 'Add simulated reader' : 'Register reader'}</Button>
              <Button onClick={() => setAdding(null)}>Cancel</Button>
            </Space>
          </Space>
        </div>
      )}
    </Card>
  );
}

export default PaymentSettingsPage;
