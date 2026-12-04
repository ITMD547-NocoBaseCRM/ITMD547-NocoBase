import { describe, expect, it, vi } from 'vitest';
vi.mock('@nocobase/database', () => ({ Op: { gt: Symbol('gt'), lt: Symbol('lt') } }));
import { sha256 } from '../network';
import { OnsiteVerification } from '../onsite';

// In-memory stand-ins for the repositories the check uses (no database).
function fakeApp(state: any) {
  const table = (name: string) => (name === 'attendanceQrRedemptions' ? state.redemptions : name === 'attendanceVerificationLogs' ? state.logs : state[name] || []);
  const repo = (name: string) => ({
    findOne: async ({ filter, filterByTk }: any) => {
      const rows = table(name);
      if (filterByTk != null) return rows.find((r: any) => String(r.id) === String(filterByTk)) || null;
      return rows.find((r: any) => Object.entries(filter || {}).every(([k, v]) => String(r[k]) === String(v))) || null;
    },
    find: async ({ filter }: any = {}) => (state[name] || []).filter((r: any) => Object.entries(filter || {}).every(([k, v]) => r[k] === v)),
    count: async () => (state.logs || []).filter((l: any) => l.outcome === 'failure').length,
    create: async ({ values }: any) => {
      if (name === 'attendanceQrRedemptions' && state.redemptions.some((r: any) => r.redemptionKey === values.redemptionKey)) {
        throw Object.assign(new Error('dup'), { name: 'SequelizeUniqueConstraintError' });
      }
      (name === 'attendanceVerificationLogs' ? state.logs : name === 'attendanceQrRedemptions' ? state.redemptions : (state[name] ||= [])).push(values);
      return { get: () => 1 };
    },
  });
  return { db: { getRepository: repo, getModel: () => ({}) }, logger: { warn: vi.fn() } } as any;
}

const TOKEN = 'T'.repeat(43);
function setup(settings: any, ip = '203.0.113.7') {
  const state: any = {
    attendanceSecuritySettings: [{ id: 1, ...settings }],
    attendanceQrTokens: [{ id: 10, kioskId: 2, locationId: 3, tokenHash: sha256(TOKEN), expiresAt: new Date(Date.now() + 20_000) }],
    attendanceKiosks: [{ id: 2, status: 'active', locationId: 3 }],
    attendanceLocations: [{ id: 3, isActive: true, approvedIps: [{ value: '203.0.113.0/24' }] }],
    redemptions: [], logs: [],
  };
  const v = new OnsiteVerification(fakeApp(state), () => ({ notify: vi.fn(), managerUserIds: async () => [], settings: async () => ({}) }) as any);
  const ctx = (action: string, qr?: string, reqIp = ip) => ({ action, user: { id: 7, label: 'staff' }, roles: ['staff'], staff: { id: 5, firstName: 'Grace' }, request: { ip: reqIp, body: qr ? { qr } : {} } }) as any;
  return { v, state, ctx };
}

describe('on-site verification check', () => {
  it('does nothing while switched off', async () => {
    const { v, ctx } = setup({});
    expect(await v.check(ctx('clock_in'))).toBeUndefined();
  });
  it('requires a QR code, then accepts a valid one on the studio network', async () => {
    const { v, ctx } = setup({ qrEnabled: true, networkEnabled: true });
    await expect(v.check(ctx('clock_in'))).rejects.toMatchObject({ code: 'qr_missing' });
    const ev: any = await v.check(ctx('clock_in', `BWATT1:${TOKEN}`));
    expect(ev.onsite).toMatchObject({ qrTokenId: '10', kioskId: '2', locationId: '3', networkApproved: true });
  });
  it('rejects a valid code from outside the studio network', async () => {
    const { v, ctx } = setup({ qrEnabled: true, networkEnabled: true });
    await expect(v.check(ctx('clock_in', `BWATT1:${TOKEN}`, '198.51.100.9'))).rejects.toMatchObject({ code: 'network' });
  });
  it('lets several employees share one code but each employee use it only once', async () => {
    const { v, state, ctx } = setup({ qrEnabled: true });
    const ev: any = await v.check(ctx('clock_in', `BWATT1:${TOKEN}`));
    await v.record(ev, 5, 'clock_in', 100, null, { id: 7, label: 'staff' });
    await v.record(ev, 6, 'clock_in', 101, null, { id: 8, label: 'other' });
    expect(state.redemptions.map((r: any) => r.redemptionKey)).toEqual(['10:5', '10:6']);
    await expect(v.record(ev, 5, 'clock_out', 100, null, { id: 7, label: 'staff' })).rejects.toMatchObject({ code: 'qr_used' });
    await expect(v.check(ctx('clock_out', `BWATT1:${TOKEN}`))).rejects.toMatchObject({ code: 'qr_used' });
  });
  it('rejects expired codes and codes from a revoked kiosk', async () => {
    const a = setup({ qrEnabled: true });
    a.state.attendanceQrTokens[0].expiresAt = new Date(Date.now() - 1);
    await expect(a.v.check(a.ctx('clock_in', `BWATT1:${TOKEN}`))).rejects.toMatchObject({ code: 'qr_expired' });
    const b = setup({ qrEnabled: true });
    b.state.attendanceKiosks[0].status = 'revoked';
    await expect(b.v.check(b.ctx('clock_in', `BWATT1:${TOKEN}`))).rejects.toMatchObject({ code: 'kiosk_unavailable' });
  });
  it('logs failures without the raw token', async () => {
    const { v, state, ctx } = setup({ qrEnabled: true });
    await expect(v.check(ctx('clock_in', 'BWATT1:' + 'Z'.repeat(43)))).rejects.toMatchObject({ code: 'qr_invalid' });
    expect(state.logs[0]).toMatchObject({ outcome: 'failure', reason: 'qr_invalid', ipMasked: '203.0.113.x' });
    expect(JSON.stringify(state.logs)).not.toContain('Z'.repeat(43));
  });
  it('break actions need nothing unless configured', async () => {
    const { v, ctx } = setup({ qrEnabled: true, networkEnabled: true });
    expect(await v.check(ctx('break_start'))).toBeUndefined();
    expect(await v.check(ctx('view'))).toBeUndefined();
  });
});
