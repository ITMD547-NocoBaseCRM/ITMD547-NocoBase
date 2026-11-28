import { Op } from '@nocobase/database';
import type { Application } from '@nocobase/server';
import { ipAllowed, parseEntry, QR_PREFIX, randomToken, resolveClientIp, sha256, tokenFromQr, trustedProxiesFromEnv } from './network';
import {
  ONSITE_MESSAGES, SecuritySettings, enrollmentCode, isPrivateOrLoopback, kioskCookie, maskIp, normalizeCode, qrTiming,
  readKioskCookie, readSecuritySettings, requirementFor, requirements, tokenProblem,
} from './onsite-core';
import type { AttendanceService } from './service';
import { AttendanceError, VerificationContext } from './verification';

/**
 * On-site attendance verification: rotating kiosk QR codes and the studio network. Plugs into the existing
 * verification layer as the "onsite" check; the QR redemption is written inside the attendance transaction
 * (`record`), so a code is consumed only when the clock / break change itself is saved.
 *
 * Secrets: QR tokens, kiosk credentials and enrollment codes are 32-byte / 10-character random values; only their
 * SHA-256 hashes are stored, and none of them is ever logged. IPs in logs are masked.
 */

const plain = (row: any) => (row?.get ? row.get({ plain: true }) : row);
const iso = (v: any) => (v ? new Date(v).toISOString() : null);
const MINUTE = 60_000;
const ADMIN_ROLES = ['root', 'admin'];
const VIEW_ROLES = ['root', 'admin', 'manager'];

export type OnsiteEvidence = {
  qrTokenId?: string; kioskId?: string; locationId?: string; networkApproved?: boolean | null; ipMasked?: string | null;
  required: { qr: boolean; network: boolean };
};

export class OnsiteVerification {
  readonly trustedProxies = trustedProxiesFromEnv();

  constructor(private readonly app: Application, private readonly attendance: () => AttendanceService) {}

  private get db(): any {
    return this.app.db;
  }

  private repo(n: string) {
    return this.db.getRepository(n);
  }

  private model(n: string) {
    return this.db.getModel(n);
  }

  // ------------------------------------------------------------------ settings and request facts

  async settingsRow() {
    return plain(await this.repo('attendanceSecuritySettings').findOne({ sort: ['id'] })) || {};
  }

  async settings(): Promise<SecuritySettings> {
    return readSecuritySettings(await this.settingsRow());
  }

  async requirements() {
    const s = await this.settings();
    return requirements(s);
  }

  /** The client IP the server trusts (TCP peer; X-Forwarded-For only from ATTENDANCE_TRUSTED_PROXIES). */
  clientIp(ctx: any): string | null {
    const peer = ctx.req?.socket?.remoteAddress || ctx.request?.ip;
    return resolveClientIp(peer, this.trustedProxies.length ? ctx.request?.headers?.['x-forwarded-for'] : null, this.trustedProxies);
  }

  private secureRequest(ctx: any) {
    if (ctx.secure || process.env.ATTENDANCE_KIOSK_COOKIE_SECURE === 'true') return true;
    const peer = ctx.req?.socket?.remoteAddress;
    return this.trustedProxies.length > 0 && ipAllowed(peer, this.trustedProxies) && String(ctx.request?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  }

  private rolesOf(ctx: any): string[] {
    return ctx.state?.currentRoles?.length ? ctx.state.currentRoles : [ctx.state?.currentRole].filter(Boolean);
  }

  private actor(ctx: any) {
    const u = ctx.state?.currentUser;
    if (!u) throw new AttendanceError('unauthenticated', 'Please sign in.', 401);
    return { id: u.id, label: u.nickname || u.username || u.email || `User ${u.id}` };
  }

  assertAdmin(ctx: any) {
    this.actor(ctx);
    if (!this.rolesOf(ctx).some((r) => ADMIN_ROLES.includes(r))) throw new AttendanceError('forbidden', 'Only Admin can change on-site verification settings.', 403);
  }

  assertViewer(ctx: any) {
    this.actor(ctx);
    if (!this.rolesOf(ctx).some((r) => VIEW_ROLES.includes(r))) throw new AttendanceError('forbidden', 'Only Admin and Manager can view on-site verification.', 403);
  }

  // ------------------------------------------------------------------ networks

  private entries(loc: any): string[] {
    return (Array.isArray(loc?.approvedIps) ? loc.approvedIps : []).map((e: any) => (typeof e === 'string' ? e : e?.value)).filter(Boolean);
  }

  private async activeLocations() {
    return (await this.repo('attendanceLocations').find({ filter: { isActive: true } })).map(plain);
  }

  /** Is the IP on an approved network (of one location, or of any active location)? */
  async networkApproved(ip: string | null, locationId?: any) {
    const locations = (await this.activeLocations()).filter((l: any) => locationId == null || String(l.id) === String(locationId));
    const entries = locations.flatMap((l: any) => this.entries(l));
    return { configured: entries.length > 0, approved: !!ip && ipAllowed(ip, entries) };
  }

  // ------------------------------------------------------------------ the verification check

  /**
   * Registered with AttendanceVerifier as "onsite". Throws a specific AttendanceError (logged as a failed attempt);
   * returns the evidence that `record` turns into the redemption and the success log.
   */
  check = async (c: VerificationContext): Promise<Record<string, unknown> | void> => {
    const s = await this.settings();
    const required = requirementFor(c.action, s);
    if (!required.qr && !required.network) return;
    const ip = c.request.ip || null;
    const evidence: OnsiteEvidence = { required, ipMasked: maskIp(ip), networkApproved: null };
    const fail = async (reason: string, extra: Partial<OnsiteEvidence> = {}) => {
      await this.log({ category: 'attempt', action: c.action, outcome: 'failure', reason, staffId: c.staff?.id, userId: c.user?.id, actorLabel: c.user?.label, ...evidence, ...extra });
      this.afterFailure(reason, c, { ...evidence, ...extra }, s).catch(() => undefined);
      throw new AttendanceError(reason, ONSITE_MESSAGES[reason] || 'On-site verification failed.', 422);
    };

    let locationId: any = null;
    if (required.qr) {
      const raw = c.request.body?.qr;
      if (raw == null || raw === '') await fail('qr_missing');
      const token = tokenFromQr(raw);
      if (!token) await fail('qr_invalid');
      const row = plain(await this.repo('attendanceQrTokens').findOne({ filter: { tokenHash: sha256(token as string) } }));
      const kiosk = row ? plain(await this.repo('attendanceKiosks').findOne({ filterByTk: row.kioskId, fields: ['id', 'status', 'locationId'] })) : null;
      const problem = tokenProblem(row, kiosk?.status ?? null, Date.now());
      if (row) Object.assign(evidence, { qrTokenId: String(row.id), kioskId: String(row.kioskId), locationId: row.locationId ? String(row.locationId) : undefined });
      if (problem) await fail(problem);
      const used = await this.repo('attendanceQrRedemptions').findOne({ filter: { redemptionKey: `${row.id}:${c.staff?.id}` } });
      if (used) await fail('qr_used');
      locationId = row.locationId;
    }
    if (required.network) {
      const net = await this.networkApproved(ip, locationId);
      evidence.networkApproved = net.approved;
      if (!net.configured) await fail('network_unconfigured');
      if (!net.approved) await fail('network');
    }
    return { onsite: evidence, method: required.qr ? 'kiosk_qr' : 'studio_network' };
  };

  /**
   * Inside the attendance transaction: consume the QR code for this employee (UNIQUE key, so the same employee can't
   * use it twice even in a race) and log the successful verification.
   */
  async record(evidence: any, staffId: any, action: string, attendanceId: any, transaction: any, actor: { id: any; label: string }) {
    const e: OnsiteEvidence | undefined = evidence?.onsite;
    if (!e) return;
    if (e.qrTokenId) {
      try {
        await this.repo('attendanceQrRedemptions').create({
          values: { redemptionKey: `${e.qrTokenId}:${staffId}`, qrTokenId: e.qrTokenId, staffId, attendanceId, action, redeemedAt: new Date() },
          transaction,
        });
      } catch (error: any) {
        if (error?.name === 'SequelizeUniqueConstraintError') throw new AttendanceError('qr_used', ONSITE_MESSAGES.qr_used, 422);
        throw error;
      }
    }
    await this.log({ category: 'attempt', action, outcome: 'success', staffId, userId: actor.id, actorLabel: actor.label, attendanceId, ...e }, transaction);
  }

  private async log(v: any, transaction?: any) {
    const values = {
      category: v.category, action: v.action, outcome: v.outcome, reason: v.reason ?? null, staffId: v.staffId ?? null, userId: v.userId ?? null,
      actorLabel: v.actorLabel ?? null, kioskId: v.kioskId ?? null, locationId: v.locationId ?? null, qrTokenId: v.qrTokenId ?? null,
      attendanceId: v.attendanceId ?? null, ipMasked: v.ipMasked ?? null, networkApproved: v.networkApproved ?? null, details: v.details ?? null,
    };
    try {
      await this.repo('attendanceVerificationLogs').create({ values, transaction });
    } catch (error: any) {
      if (transaction) throw error;
      this.app.logger.warn('attendance: verification log write failed', { error: error?.message });
    }
  }

  // ------------------------------------------------------------------ alerts

  /** Sends a notice once per key (UNIQUE alertKey). */
  private async alert(key: string, kind: string, title: string, message: string, recipients?: number[]) {
    try {
      await this.repo('attendanceSecurityAlerts').create({ values: { alertKey: key.slice(0, 250), kind, message } });
    } catch (error: any) {
      if (error?.name === 'SequelizeUniqueConstraintError') return false;
      throw error;
    }
    const svc = this.attendance();
    const link = (await this.settingsPageLink()) || (await svc.settings()).managementLink;
    await svc.notify(recipients || (await svc.managerUserIds()), title, message, link, `att-security:${key}`);
    return true;
  }

  private async settingsPageLink() {
    const route = plain(await this.repo('desktopRoutes').findOne({ filter: { title: 'Attendance Settings', type: 'flowPage' }, fields: ['schemaUid'] }));
    return route?.schemaUid ? `/admin/${route.schemaUid}` : null;
  }

  private async afterFailure(reason: string, c: VerificationContext, e: Partial<OnsiteEvidence>, s: SecuritySettings) {
    const staffName = [c.staff?.firstName, c.staff?.lastName].filter(Boolean).join(' ') || 'An employee';
    if (reason === 'qr_used' && e.qrTokenId) {
      await this.alert(`replay:${e.qrTokenId}:${c.staff?.id}`, 'replay', 'Attendance: QR code reused',
        `${staffName} tried to use the same kiosk QR code twice (${c.action.replace('_', ' ')}). This can be an honest double scan, or a shared photo of the code.`);
    }
    if (!c.staff?.id) return;
    const since = new Date(Date.now() - 10 * MINUTE);
    const failures = await this.repo('attendanceVerificationLogs').count({ filter: { staffId: c.staff.id, outcome: 'failure', createdAt: { $gte: since } } });
    if (failures >= s.failureAlertThreshold) {
      await this.alert(`failures:${c.staff.id}:${Math.floor(Date.now() / 3_600_000)}`, 'repeated_failures', 'Attendance: repeated verification failures',
        `${staffName} failed on-site verification ${failures} times in 10 minutes (latest: ${ONSITE_MESSAGES[reason] ? reason.replace(/_/g, ' ') : reason}).`);
    }
  }

  // ------------------------------------------------------------------ kiosk (public, cookie-authenticated)

  private async kioskFromCookie(ctx: any) {
    const cred = readKioskCookie(ctx.request?.headers?.cookie);
    if (!cred) return null;
    const kiosk = plain(await this.repo('attendanceKiosks').findOne({ filter: { id: cred.kioskId, credentialHash: sha256(cred.secret) } }));
    return kiosk || null;
  }

  async kioskEnroll(ctx: any, input: any) {
    const code = normalizeCode(input?.code);
    const ip = this.clientIp(ctx);
    if (code.length !== 10) throw new AttendanceError('enroll_invalid', 'Enter the 10-character enrollment code from the Attendance Settings page.', 422);
    const kiosk = plain(await this.repo('attendanceKiosks').findOne({ filter: { enrollmentCodeHash: sha256(code), status: 'pending' } }));
    if (!kiosk || !kiosk.enrollmentExpiresAt || new Date(kiosk.enrollmentExpiresAt).getTime() <= Date.now()) {
      await this.log({ category: 'kiosk', action: 'kiosk_enroll', outcome: 'failure', reason: kiosk ? 'enroll_expired' : 'enroll_invalid', kioskId: kiosk?.id, ipMasked: maskIp(ip) });
      throw new AttendanceError('enroll_invalid', 'This enrollment code is not valid or has expired. Create a new code on the Attendance Settings page.', 422);
    }
    const secret = randomToken();
    // Compare-and-set on the code hash: the code works once even if submitted twice at the same moment.
    const [won] = await this.model('attendanceKiosks').update(
      { status: 'active', credentialHash: sha256(secret), enrollmentCodeHash: null, enrollmentExpiresAt: null, registeredAt: new Date(), lastSeenAt: new Date(), lastSeenIpMasked: maskIp(ip), revokedAt: null, unavailableNotifiedAt: null },
      { where: { id: kiosk.id, enrollmentCodeHash: sha256(code), status: 'pending' } },
    );
    if (!won) throw new AttendanceError('enroll_invalid', 'This enrollment code has already been used.', 422);
    ctx.append('Set-Cookie', kioskCookie(`${kiosk.id}.${secret}`, { secure: this.secureRequest(ctx) }));
    await this.log({ category: 'kiosk', action: 'kiosk_enrolled', outcome: 'success', kioskId: kiosk.id, locationId: kiosk.locationId, ipMasked: maskIp(ip) });
    return this.kioskStatus(ctx, { id: kiosk.id });
  }

  /** What the kiosk screen shows: registration, location, branding, whether codes can be shown (no secrets). */
  async kioskStatus(ctx: any, known?: { id: any }) {
    const kiosk = known ? plain(await this.repo('attendanceKiosks').findOne({ filterByTk: known.id })) : await this.kioskFromCookie(ctx);
    const system = plain(await this.repo('systemSettings').findOne({}));
    const base = { serverNow: new Date().toISOString(), brand: { title: system?.title || 'Beauty Within', timeZone: system?.options?.bwBusinessHours?.timeZone || 'America/Chicago' } };
    if (!kiosk) return { ...base, registered: false };
    const location = kiosk.locationId ? plain(await this.repo('attendanceLocations').findOne({ filterByTk: kiosk.locationId })) : null;
    const s = await this.settings();
    const ip = this.clientIp(ctx);
    const net = s.networkEnabled ? await this.networkApproved(ip, kiosk.locationId) : { configured: true, approved: true };
    return {
      ...base, registered: true,
      kiosk: { id: String(kiosk.id), name: kiosk.name, status: kiosk.status },
      location: location ? { name: location.name, timeZone: location.timeZone || base.brand.timeZone, address: location.address || '' } : null,
      qrEnabled: s.qrEnabled, networkEnabled: s.networkEnabled, networkApproved: net.approved && net.configured, ttlSeconds: s.qrTtlSeconds,
    };
  }

  /** A fresh QR code for an active kiosk on an approved network. */
  async kioskToken(ctx: any) {
    const kiosk = await this.kioskFromCookie(ctx);
    if (!kiosk) throw new AttendanceError('kiosk_unregistered', 'This device is not registered as an attendance kiosk.', 403);
    if (kiosk.status !== 'active') throw new AttendanceError('kiosk_unavailable', kiosk.status === 'revoked' ? 'This kiosk has been revoked by an Admin.' : 'This kiosk is disabled. Ask an Admin to enable it.', 403);
    const s = await this.settings();
    const ip = this.clientIp(ctx);
    await this.model('attendanceKiosks').update({ lastSeenAt: new Date(), lastSeenIpMasked: maskIp(ip), unavailableNotifiedAt: null }, { where: { id: kiosk.id } });
    if (!s.qrEnabled) return { qrEnabled: false, serverNow: new Date().toISOString() };
    if (s.networkEnabled) {
      const net = await this.networkApproved(ip, kiosk.locationId);
      if (!net.configured || !net.approved) {
        await this.alert(`kiosk-network:${kiosk.id}:${Math.floor(Date.now() / 3_600_000)}`, 'kiosk_network', 'Attendance kiosk off the studio network',
          `Kiosk "${kiosk.name}" is not on an approved studio network, so it can't show attendance codes. If the studio's internet connection changed, an Admin can approve the new network.`).catch(() => undefined);
        throw new AttendanceError('network', 'This kiosk is not on an approved studio network, so it cannot show attendance codes.', 403);
      }
    }
    const token = randomToken();
    const now = Date.now();
    const t = qrTiming(now, s.qrTtlSeconds);
    await this.repo('attendanceQrTokens').create({ values: { kioskId: kiosk.id, locationId: kiosk.locationId, tokenHash: sha256(token), issuedAt: new Date(now), expiresAt: new Date(t.expiresAt) } });
    return { qrEnabled: true, qr: `${QR_PREFIX}${token}`, serverNow: new Date(now).toISOString(), expiresAt: new Date(t.expiresAt).toISOString(), rotateAt: new Date(t.rotateAt).toISOString(), ttlSeconds: s.qrTtlSeconds };
  }

  kioskForget(ctx: any) {
    ctx.append('Set-Cookie', kioskCookie('', { secure: this.secureRequest(ctx) }));
    return { ok: true };
  }

  // ------------------------------------------------------------------ Admin / Manager

  private presentKiosk(k: any, locations: Map<string, any>) {
    const stale = k.status === 'active' && (!k.lastSeenAt || Date.now() - new Date(k.lastSeenAt).getTime() > 10 * MINUTE);
    return {
      id: String(k.id), name: k.name, status: k.status, locationId: k.locationId ? String(k.locationId) : null, location: locations.get(String(k.locationId))?.name || null,
      registeredAt: iso(k.registeredAt), lastSeenAt: iso(k.lastSeenAt), lastSeenIpMasked: k.lastSeenIpMasked || null, revokedAt: iso(k.revokedAt),
      enrollmentPending: k.status === 'pending' && !!k.enrollmentExpiresAt && new Date(k.enrollmentExpiresAt).getTime() > Date.now(),
      enrollmentExpiresAt: iso(k.enrollmentExpiresAt), online: k.status === 'active' && !stale,
    };
  }

  async overview(ctx: any) {
    this.assertViewer(ctx);
    const isAdmin = this.rolesOf(ctx).some((r) => ADMIN_ROLES.includes(r));
    const s = await this.settings();
    const locations = (await this.repo('attendanceLocations').find({ sort: ['id'] })).map(plain);
    const byId = new Map<string, any>(locations.map((l: any) => [String(l.id), l]));
    const kiosks = (await this.repo('attendanceKiosks').find({ sort: ['id'], fields: ['id', 'name', 'status', 'locationId', 'registeredAt', 'lastSeenAt', 'lastSeenIpMasked', 'revokedAt', 'enrollmentExpiresAt'] })).map(plain);
    const ip = this.clientIp(ctx);
    const warnings: string[] = [];
    if (ip && isPrivateOrLoopback(ip)) warnings.push(`The server sees your address as ${ip}, a private or local address. In production, the app must run behind a proxy listed in ATTENDANCE_TRUSTED_PROXIES so it sees the studio's public IP (see docs/attendance-onsite.md).`);
    if (s.networkEnabled && !locations.some((l: any) => l.isActive && this.entries(l).length)) warnings.push('Studio network verification is on but no location has an approved network.');
    if (s.qrEnabled && !kiosks.some((k: any) => k.status === 'active')) warnings.push('QR verification is on but no kiosk is active.');
    return {
      canEdit: isAdmin, settings: s, requirements: requirements(s),
      currentIp: ip, currentIpApproved: ip ? (await this.networkApproved(ip)).approved : false,
      trustedProxiesConfigured: this.trustedProxies.length > 0, warnings,
      locations: locations.map((l: any) => ({
        id: String(l.id), name: l.name, address: l.address || '', timeZone: l.timeZone || '', isActive: !!l.isActive,
        approvedIps: (Array.isArray(l.approvedIps) ? l.approvedIps : []).map((e: any) => (typeof e === 'string' ? { value: e } : e)),
      })),
      kiosks: kiosks.map((k: any) => this.presentKiosk(k, byId)),
    };
  }

  async updateSettings(ctx: any, input: any) {
    this.assertAdmin(ctx);
    const actor = this.actor(ctx);
    const row = await this.settingsRow();
    const before = readSecuritySettings(row);
    const next = readSecuritySettings({ ...row, ...input });
    for (const k of Object.keys(next) as Array<keyof SecuritySettings>) {
      if (input && k in input && (input as any)[k] !== next[k]) throw new AttendanceError('invalid', `Invalid value for ${k}.`, 422);
    }
    if (next.qrEnabled && !before.qrEnabled && !(await this.repo('attendanceKiosks').count({ filter: { status: 'active' } }))) {
      throw new AttendanceError('no_kiosk', 'Register and activate a kiosk before turning on QR verification.', 422);
    }
    if (next.networkEnabled && !before.networkEnabled && !(await this.activeLocations()).some((l: any) => this.entries(l).length)) {
      throw new AttendanceError('no_network', 'Approve the studio network for a location before turning on network verification.', 422);
    }
    const values: any = {};
    for (const k of Object.keys(next) as Array<keyof SecuritySettings>) if (input && k in input) values[k] = next[k];
    await this.repo('attendanceSecuritySettings').update({ filterByTk: row.id, values });
    const changed = Object.keys(values).filter((k) => (before as any)[k] !== (next as any)[k]);
    if (changed.length) {
      await this.log({ category: 'settings', action: 'settings_changed', outcome: 'success', userId: actor.id, actorLabel: actor.label, details: { changed, before: Object.fromEntries(changed.map((k) => [k, (before as any)[k]])), after: Object.fromEntries(changed.map((k) => [k, (next as any)[k]])) } });
      if (changed.some((k) => ['qrEnabled', 'networkEnabled'].includes(k))) {
        await this.alert(`settings:${Date.now()}`, 'settings', 'Attendance verification settings changed',
          `${actor.label} turned QR verification ${next.qrEnabled ? 'on' : 'off'} and studio network verification ${next.networkEnabled ? 'on' : 'off'}.`).catch(() => undefined);
      }
    }
    return this.overview(ctx);
  }

  async saveLocation(ctx: any, input: any) {
    this.assertAdmin(ctx);
    const actor = this.actor(ctx);
    const nameText = String(input?.name || '').trim().slice(0, 120);
    if (!nameText) throw new AttendanceError('invalid', 'Enter a location name.', 422);
    const values: any = { name: nameText, address: String(input?.address || '').trim().slice(0, 300), timeZone: String(input?.timeZone || '').trim().slice(0, 60) || null };
    if (values.timeZone) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: values.timeZone });
      } catch {
        throw new AttendanceError('invalid', 'Unknown time zone.', 422);
      }
    }
    if (typeof input?.isActive === 'boolean') values.isActive = input.isActive;
    let id = input?.id;
    if (id) await this.repo('attendanceLocations').update({ filterByTk: id, values });
    else id = (await this.repo('attendanceLocations').create({ values: { ...values, approvedIps: [] } })).get('id');
    await this.log({ category: 'network', action: input?.id ? 'location_updated' : 'location_created', outcome: 'success', userId: actor.id, actorLabel: actor.label, locationId: id, details: values });
    return this.overview(ctx);
  }

  /** Approve a network for a location: a typed address / CIDR range, or (`useCurrent`) the address of this request. */
  async addNetwork(ctx: any, input: any) {
    this.assertAdmin(ctx);
    const actor = this.actor(ctx);
    const loc = plain(await this.repo('attendanceLocations').findOne({ filterByTk: input?.locationId }));
    if (!loc) throw new AttendanceError('not_found', 'Location not found.', 404);
    const raw = input?.useCurrent === true ? this.clientIp(ctx) : input?.value;
    const entry = parseEntry(raw);
    if (!entry) throw new AttendanceError('invalid', 'Enter a valid IPv4 / IPv6 address or a CIDR range (no wider than /16 for IPv4 or /32 for IPv6).', 422);
    const list = (Array.isArray(loc.approvedIps) ? loc.approvedIps : []).map((e: any) => (typeof e === 'string' ? { value: e } : e));
    if (list.some((e: any) => parseEntry(e.value)?.text === entry.text)) throw new AttendanceError('exists', 'This network is already approved for the location.', 409);
    const added = { value: entry.text, label: String(input?.label || '').trim().slice(0, 80) || null, addedAt: new Date().toISOString(), addedBy: actor.label, detected: input?.useCurrent === true };
    await this.repo('attendanceLocations').update({ filterByTk: loc.id, values: { approvedIps: [...list, added] } });
    await this.log({ category: 'network', action: 'network_added', outcome: 'success', userId: actor.id, actorLabel: actor.label, locationId: loc.id, details: { value: entry.text, label: added.label, detected: added.detected } });
    await this.alert(`network-added:${loc.id}:${entry.text}:${Date.now()}`, 'network_change', 'Attendance: studio network approved',
      `${actor.label} approved the network ${entry.text} for ${loc.name}. Clock-ins from this network will pass network verification.`).catch(() => undefined);
    return this.overview(ctx);
  }

  async removeNetwork(ctx: any, input: any) {
    this.assertAdmin(ctx);
    const actor = this.actor(ctx);
    const loc = plain(await this.repo('attendanceLocations').findOne({ filterByTk: input?.locationId }));
    if (!loc) throw new AttendanceError('not_found', 'Location not found.', 404);
    const list = (Array.isArray(loc.approvedIps) ? loc.approvedIps : []).map((e: any) => (typeof e === 'string' ? { value: e } : e));
    const next = list.filter((e: any) => e.value !== input?.value);
    if (next.length === list.length) throw new AttendanceError('not_found', 'That network is not on the list.', 404);
    await this.repo('attendanceLocations').update({ filterByTk: loc.id, values: { approvedIps: next } });
    await this.log({ category: 'network', action: 'network_removed', outcome: 'success', userId: actor.id, actorLabel: actor.label, locationId: loc.id, details: { value: input.value } });
    await this.alert(`network-removed:${loc.id}:${input.value}:${Date.now()}`, 'network_change', 'Attendance: studio network removed',
      `${actor.label} removed the network ${input.value} from ${loc.name}.`).catch(() => undefined);
    return this.overview(ctx);
  }

  /** New kiosk (or re-enrollment of an existing one): returns the one-time code once; only its hash is stored. */
  async createEnrollment(ctx: any, input: any) {
    this.assertAdmin(ctx);
    const actor = this.actor(ctx);
    const code = enrollmentCode();
    const expiresAt = new Date(Date.now() + 15 * MINUTE);
    let kioskId = input?.kioskId;
    if (kioskId) {
      const k = plain(await this.repo('attendanceKiosks').findOne({ filterByTk: kioskId }));
      if (!k) throw new AttendanceError('not_found', 'Kiosk not found.', 404);
      // Re-enrolling replaces the device credential: the old device stops working at once.
      await this.repo('attendanceKiosks').update({ filterByTk: k.id, values: { status: 'pending', credentialHash: null, enrollmentCodeHash: sha256(code), enrollmentExpiresAt: expiresAt, registeredById: actor.id } });
    } else {
      const nameText = String(input?.name || '').trim().slice(0, 80);
      const loc = plain(await this.repo('attendanceLocations').findOne({ filterByTk: input?.locationId }));
      if (!nameText) throw new AttendanceError('invalid', 'Enter a kiosk name.', 422);
      if (!loc) throw new AttendanceError('invalid', 'Choose the location of this kiosk.', 422);
      kioskId = (await this.repo('attendanceKiosks').create({ values: { name: nameText, locationId: loc.id, status: 'pending', enrollmentCodeHash: sha256(code), enrollmentExpiresAt: expiresAt, registeredById: actor.id } })).get('id');
    }
    await this.log({ category: 'kiosk', action: input?.kioskId ? 'kiosk_reenroll_started' : 'kiosk_created', outcome: 'success', userId: actor.id, actorLabel: actor.label, kioskId });
    return { kioskId: String(kioskId), code: `${code.slice(0, 5)}-${code.slice(5)}`, expiresAt: expiresAt.toISOString(), kioskPath: '/attendance-kiosk' };
  }

  async setKioskStatus(ctx: any, input: any) {
    this.assertAdmin(ctx);
    const actor = this.actor(ctx);
    const status = String(input?.status || '');
    if (!['active', 'disabled', 'revoked'].includes(status)) throw new AttendanceError('invalid', 'Unknown kiosk status.', 422);
    const k = plain(await this.repo('attendanceKiosks').findOne({ filterByTk: input?.kioskId }));
    if (!k) throw new AttendanceError('not_found', 'Kiosk not found.', 404);
    if (status === 'active' && !(k.status === 'disabled' && k.credentialHash)) throw new AttendanceError('invalid', k.status === 'revoked' ? 'A revoked kiosk must be enrolled again.' : 'Only a disabled kiosk can be enabled.', 422);
    const values: any = { status };
    if (status === 'revoked') Object.assign(values, { credentialHash: null, enrollmentCodeHash: null, enrollmentExpiresAt: null, revokedAt: new Date(), revokedById: actor.id });
    await this.repo('attendanceKiosks').update({ filterByTk: k.id, values });
    // Codes already on screen stop working immediately.
    if (status !== 'active') await this.model('attendanceQrTokens').update({ revokedAt: new Date() }, { where: { kioskId: k.id, revokedAt: null, expiresAt: { [Op.gt]: new Date() } } });
    await this.log({ category: 'kiosk', action: `kiosk_${status === 'active' ? 'enabled' : status}`, outcome: 'success', userId: actor.id, actorLabel: actor.label, kioskId: k.id, locationId: k.locationId });
    if (status !== 'active') {
      await this.alert(`kiosk-${status}:${k.id}:${Date.now()}`, `kiosk_${status}`, `Attendance kiosk ${status}`, `${actor.label} ${status === 'revoked' ? 'revoked' : 'disabled'} the kiosk "${k.name}". It can no longer show attendance codes.`).catch(() => undefined);
    }
    return this.overview(ctx);
  }

  async logs(ctx: any, input: any) {
    this.assertViewer(ctx);
    const filter: any = {};
    for (const k of ['category', 'outcome', 'reason', 'action'] as const) if (input?.[k]) filter[k] = String(input[k]);
    for (const k of ['staffId', 'kioskId', 'locationId'] as const) if (input?.[k] && /^\d+$/.test(String(input[k]))) filter[k] = String(input[k]);
    const range: any = {};
    if (/^\d{4}-\d{2}-\d{2}/.test(String(input?.from || ''))) range.$gte = new Date(String(input.from));
    if (/^\d{4}-\d{2}-\d{2}/.test(String(input?.to || ''))) range.$lt = new Date(new Date(String(input.to)).getTime() + 24 * 3600 * 1000);
    if (Object.keys(range).length) filter.createdAt = range;
    const page = Math.max(1, Number(input?.page) || 1);
    const pageSize = Math.min(100, Math.max(10, Number(input?.pageSize) || 25));
    const [rows, count] = await this.repo('attendanceVerificationLogs').findAndCount({ filter, sort: ['-createdAt', '-id'], limit: pageSize, offset: (page - 1) * pageSize });
    const staff = new Map((await this.repo('staff').find({ fields: ['id', 'firstName', 'lastName'] })).map(plain).map((s: any) => [String(s.id), [s.firstName, s.lastName].filter(Boolean).join(' ')]));
    const kiosks = new Map((await this.repo('attendanceKiosks').find({ fields: ['id', 'name'] })).map(plain).map((k: any) => [String(k.id), k.name]));
    const locations = new Map((await this.repo('attendanceLocations').find({ fields: ['id', 'name'] })).map(plain).map((l: any) => [String(l.id), l.name]));
    return {
      page, pageSize, count,
      items: rows.map(plain).map((r: any) => ({
        id: String(r.id), at: iso(r.createdAt), category: r.category, action: r.action, outcome: r.outcome, reason: r.reason,
        employee: r.staffId ? staff.get(String(r.staffId)) || `#${r.staffId}` : null, staffId: r.staffId ? String(r.staffId) : null, actor: r.actorLabel,
        kiosk: r.kioskId ? kiosks.get(String(r.kioskId)) || `#${r.kioskId}` : null, location: r.locationId ? locations.get(String(r.locationId)) || null : null,
        ipMasked: r.ipMasked, networkApproved: r.networkApproved, attendanceId: r.attendanceId ? String(r.attendanceId) : null, details: r.details,
      })),
      staff: [...staff.entries()].map(([id, n]) => ({ id, name: n })),
    };
  }

  // ------------------------------------------------------------------ maintenance (runs with the 15-minute scan)

  async maintain(now = new Date()) {
    const s = await this.settings();
    const counts = { tokens: 0, redemptions: 0, logs: 0, kioskAlerts: 0 };
    const day = 24 * 3600 * 1000;
    const retention = new Date(now.getTime() - s.logRetentionDays * day);
    // Tokens are useless a minute after they expire; redemptions are kept as long as the log.
    counts.redemptions = await this.model('attendanceQrRedemptions').destroy({ where: { redeemedAt: { [Op.lt]: retention } } });
    counts.tokens = await this.model('attendanceQrTokens').destroy({ where: { expiresAt: { [Op.lt]: new Date(now.getTime() - day) } } });
    counts.logs = await this.model('attendanceVerificationLogs').destroy({ where: { createdAt: { [Op.lt]: retention } } });
    await this.model('attendanceSecurityAlerts').destroy({ where: { createdAt: { [Op.lt]: retention } } });
    if (s.qrEnabled) {
      const { timeZone, open, close } = await this.attendance().businessHours();
      const hm = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
      if (hm >= open && hm < close) {
        const stale = (await this.repo('attendanceKiosks').find({ filter: { status: 'active', unavailableNotifiedAt: null, lastSeenAt: { $lt: new Date(now.getTime() - 15 * MINUTE) } } })).map(plain);
        for (const k of stale) {
          const [won] = await this.model('attendanceKiosks').update({ unavailableNotifiedAt: now }, { where: { id: k.id, unavailableNotifiedAt: null } });
          if (!won) continue;
          counts.kioskAlerts += 1;
          await this.log({ category: 'kiosk', action: 'kiosk_unavailable', outcome: 'failure', reason: 'kiosk_offline', kioskId: k.id, locationId: k.locationId });
          await this.alert(`kiosk-offline:${k.id}:${now.getTime()}`, 'kiosk_unavailable', 'Attendance kiosk offline',
            `Kiosk "${k.name}" hasn't been seen since ${new Date(k.lastSeenAt).toLocaleTimeString('en-US', { timeZone, hour: 'numeric', minute: '2-digit' })}. Employees can't scan in until it's back online (check the tablet's power and Wi-Fi).`).catch(() => undefined);
        }
      }
    }
    return counts;
  }
}
