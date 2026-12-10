import { Op } from '@nocobase/database';
import PluginNotificationManagerServer from '@nocobase/plugin-notification-manager';
import type { Application } from '@nocobase/server';
import { INVITATIONS, REMINDERS, REMINDER_SETTINGS, REVIEWS } from '../constants';
import { emailDeliveryDecision, invitationState, isReviewableAppointment, sanitizeError } from './core/policy';
import {
  DEFAULT_REMINDER_SETTINGS,
  normalizeSettings,
  OPEN_STATUSES,
  planDue,
  reminderSchedule,
  ReminderSettings,
  renderNotification,
  renderReminderEmail,
  STOP_MESSAGES,
  stopReason,
  StopReason,
} from './core/reminders';
import { generateToken, reviewUrl } from './core/tokens';
import type { ReviewService } from './service';
import { ReviewError } from './service';

const LOCK_MS = 5 * 60 * 1000;
/** Manual retries are capped too: nobody can send unlimited reminders. */
const MAX_TOTAL_ATTEMPTS = 10;
export const IN_APP_CHANNEL = 'review-reminders-in-app';
export const REVIEWS_TAB_TITLE = 'Customer Reviews';

const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
const isUnique = (error: any) => error && (error.name === 'SequelizeUniqueConstraintError' || error.parent?.code === '23505');
const personName = (p: any) => (p ? [p.firstName, p.lastName].filter(Boolean).join(' ').trim() : '');

export type ReminderRunResult = { due: number; sent: number; failed: number; cancelled: number; superseded: number; scheduled: number; disabled?: boolean };

/**
 * Automated review reminders (docs/customer-reviews.md → Reminders). Uses ReviewService for appointments,
 * consent, technicians, link building and the SMTP mailer, so reminders follow exactly the same rules as the
 * initial invitation email.
 */
export class ReminderService {
  private readonly app: Application;
  private readonly reviews: ReviewService;

  constructor(app: Application, reviews: ReviewService) {
    this.app = app;
    this.reviews = reviews;
  }

  private get db() {
    return this.app.db;
  }
  private repo(name: string) {
    return this.db.getRepository(name);
  }
  private model(name: string): any {
    return this.db.getModel(name);
  }
  private get timeZone() {
    return (process.env.REVIEW_TIME_ZONE || 'America/Chicago').trim();
  }

  // ------------------------------------------------------------------ settings

  async settings(): Promise<ReminderSettings> {
    if (!this.db.getCollection(REMINDER_SETTINGS)) return DEFAULT_REMINDER_SETTINGS;
    const row = await this.repo(REMINDER_SETTINGS).findOne({ filterByTk: 1 });
    return normalizeSettings(row ? row.toJSON() : null);
  }

  async ensureSettingsRow() {
    const repo = this.repo(REMINDER_SETTINGS);
    if (!(await repo.findOne({ filterByTk: 1 }))) await repo.create({ values: { id: 1, ...DEFAULT_REMINDER_SETTINGS } });
  }

  async updateSettings(values: Record<string, unknown>, userId: unknown) {
    const next = normalizeSettings({ ...(await this.settings()), ...values });
    await this.ensureSettingsRow();
    await this.repo(REMINDER_SETTINGS).update({ filterByTk: 1, values: { ...next, updatedById: str(userId) } });
    return next;
  }

  // ------------------------------------------------------------------ scheduling

  /**
   * Schedules the two reminders of invitations whose email was just sent successfully. Idempotent: the unique
   * (invitationId, reminderNumber) index keeps the first schedule (counted from the first successful send).
   */
  async scheduleFor(invitations: Array<{ id: unknown; appointmentId: unknown; customerId: unknown; staffId: unknown; channel?: string | null }>, sentAt: Date) {
    const settings = await this.settings();
    let created = 0;
    for (const inv of invitations) {
      if (inv.channel && inv.channel !== 'email') continue;
      for (const step of reminderSchedule(sentAt, settings)) {
        try {
          await this.repo(REMINDERS).create({
            values: {
              invitationId: inv.id,
              appointmentId: inv.appointmentId,
              customerId: inv.customerId,
              staffId: inv.staffId,
              reminderNumber: step.reminderNumber,
              scheduledAt: step.scheduledAt,
              status: 'scheduled',
            },
          });
          created += 1;
        } catch (error) {
          if (!isUnique(error)) throw error;
        }
      }
    }
    return created;
  }

  /**
   * Self-healing: active invitations whose email was sent but that have no reminder rows (sent before this
   * feature, or the scheduling step was interrupted). Counted from the invitation's send time.
   */
  async scheduleMissing(now = new Date()) {
    const invitations = (
      await this.repo(INVITATIONS).find({
        filter: { channel: 'email', deliveryStatus: 'sent', sentAt: { $notEmpty: true }, usedAt: { $empty: true }, revokedAt: { $empty: true }, expiresAt: { $gt: now.toISOString() } },
        fields: ['id', 'appointmentId', 'customerId', 'staffId', 'channel', 'sentAt'],
        except: ['tokenHash'],
      })
    ).map((r: any) => r.toJSON());
    if (!invitations.length) return 0;
    const have = new Set(
      (await this.repo(REMINDERS).find({ filter: { invitationId: { $in: invitations.map((i: any) => String(i.id)) } }, fields: ['invitationId'] })).map((r: any) => String(r.get('invitationId'))),
    );
    let created = 0;
    for (const inv of invitations) if (!have.has(String(inv.id))) created += await this.scheduleFor([inv], new Date(inv.sentAt));
    return created;
  }

  /** Stops every open reminder of these invitations (review submitted, revoked, opt-out, ...). */
  async cancelOpen(invitationIds: unknown[], reason: StopReason, transaction?: any) {
    if (!invitationIds.length) return 0;
    const [count] = await this.model(REMINDERS).update(
      { status: 'cancelled', stopReason: reason, lastError: null, lockedUntil: null },
      { where: { invitationId: invitationIds.map(String), status: { [Op.in]: ['scheduled', 'failed'] } }, transaction },
    );
    return count;
  }

  /** Staff resent the invitation (new token): earlier reminder links stop working too. */
  async retireTokens(invitationIds: unknown[], transaction?: any) {
    if (!invitationIds.length) return;
    await this.model(REMINDERS).update(
      { tokenRetiredAt: new Date() },
      { where: { invitationId: invitationIds.map(String), tokenHash: { [Op.ne]: null }, tokenRetiredAt: null }, transaction },
    );
  }

  /** Invitation id for a reminder link's token hash, or null. Used by the public review page. */
  async invitationIdForTokenHash(tokenHash: string, transaction?: any): Promise<string | null> {
    const row = await this.model(REMINDERS).findOne({ where: { tokenHash, tokenRetiredAt: null }, attributes: ['invitationId'], transaction });
    return row ? String(row.get('invitationId')) : null;
  }

  // ------------------------------------------------------------------ sending

  /**
   * One scheduler run: schedule missing reminders, supersede overlapping first reminders, then send every due
   * reminder, one email per appointment and reminder number (technicians consolidated into one email).
   * Safe to run concurrently and repeatedly: each reminder is claimed with a compare-and-set before sending.
   */
  async processDue(options: { now?: Date } = {}): Promise<ReminderRunResult> {
    const now = options.now || new Date();
    const settings = await this.settings();
    const result: ReminderRunResult = { due: 0, sent: 0, failed: 0, cancelled: 0, superseded: 0, scheduled: 0 };
    if (!settings.enabled) return { ...result, disabled: true };
    result.scheduled = await this.scheduleMissing(now);

    const open = (await this.repo(REMINDERS).find({ filter: { status: { $in: OPEN_STATUSES }, scheduledAt: { $lte: now.toISOString() } }, except: ['tokenHash'], limit: 500 })).map((r: any) => r.toJSON());
    if (!open.length) return result;
    // Include the sibling reminder of each invitation so planDue sees both.
    const siblings = (await this.repo(REMINDERS).find({ filter: { invitationId: { $in: Array.from(new Set(open.map((r: any) => String(r.invitationId)))) } }, except: ['tokenHash'] })).map((r: any) => r.toJSON());
    const plan = planDue(
      siblings.map((r: any) => ({ ...r, id: String(r.id), invitationId: String(r.invitationId) })),
      now.getTime(),
      settings,
    );
    for (const row of plan.supersede) {
      const [n] = await this.model(REMINDERS).update(
        { status: 'superseded', stopReason: null, lockedUntil: null },
        { where: { id: row.id, status: { [Op.in]: ['scheduled', 'failed'] } } },
      );
      result.superseded += n;
    }
    result.due = plan.send.length;
    const groups = new Map<string, string[]>();
    for (const row of plan.send) {
      const full = siblings.find((s: any) => String(s.id) === row.id);
      const key = `${full.appointmentId}:${full.reminderNumber}`;
      groups.set(key, [...(groups.get(key) || []), row.id]);
    }
    for (const ids of groups.values()) {
      const outcome = await this.sendGroup(ids, { trigger: 'schedule', settings, now, manual: false });
      result.sent += outcome.sent;
      result.failed += outcome.failed;
      result.cancelled += outcome.cancelled;
    }
    return result;
  }

  /**
   * Claims, re-checks and sends one consolidated reminder email for reminders of the same appointment and number.
   * Every check happens again here, immediately before sending.
   */
  private async sendGroup(reminderIds: string[], o: { trigger: string; settings: ReminderSettings; now: Date; manual: boolean; userId?: string | null }) {
    const Reminder = this.model(REMINDERS);
    const out = { sent: 0, failed: 0, cancelled: 0, claimed: 0, message: '' as string };
    const claimed: any[] = [];
    for (const id of reminderIds) {
      const row = await Reminder.findOne({ where: { id } });
      if (!row) continue;
      const attempts = Number(row.get('attempts') || 0);
      if (attempts >= (o.manual ? MAX_TOTAL_ATTEMPTS : o.settings.maxAttempts)) continue;
      const now = new Date();
      const [ok] = await Reminder.update(
        { status: 'sending', attempts: attempts + 1, lastAttemptAt: now, lockedUntil: new Date(now.getTime() + LOCK_MS), trigger: o.trigger, lastError: null, ...(o.userId ? { createdById: o.userId } : {}) },
        {
          where: {
            id,
            attempts,
            [Op.or]: [{ status: { [Op.in]: ['scheduled', 'failed'] } }, { status: 'sending', lockedUntil: { [Op.lt]: now } }],
          },
        },
      );
      if (ok) claimed.push((await Reminder.findOne({ where: { id } })).toJSON());
    }
    out.claimed = claimed.length;
    if (!claimed.length) return out;

    const now = Date.now();
    const appointment = await this.reviews.loadAppointment(claimed[0].appointmentId);
    const decision = emailDeliveryDecision(appointment?.customer, await this.reviews.loadSuppressions(appointment?.customerId ?? claimed[0].customerId));
    const invitations = Object.fromEntries(
      (await this.repo(INVITATIONS).find({ filter: { id: { $in: claimed.map((r) => String(r.invitationId)) } }, except: ['tokenHash'] })).map((r: any) => [String(r.get('id')), r.toJSON()]),
    );
    const sendable: any[] = [];
    for (const row of claimed) {
      const invitation = invitations[String(row.invitationId)];
      const hasReview = !!(await this.repo(REVIEWS).findOne({ filter: { appointmentId: row.appointmentId, staffId: row.staffId }, fields: ['id'] }));
      const stop = stopReason({
        invitation,
        appointmentReviewable: !!appointment && isReviewableAppointment(appointment) && String(appointment.customerId) === String(row.customerId),
        hasReview,
        emailDecision: decision,
        reminderNumber: Number(row.reminderNumber),
        now,
      });
      if (stop) {
        await Reminder.update({ status: 'cancelled', stopReason: stop.reason, lockedUntil: null }, { where: { id: row.id } });
        await this.cancelOpen([row.invitationId], stop.reason);
        out.cancelled += 1;
        out.message = stop.message;
      } else {
        sendable.push({ ...row, invitation });
      }
    }
    if (!sendable.length) return out;

    // New link tokens for this email (the original token is never stored). Only their hashes are kept.
    const tokens = new Map<string, string>();
    try {
      for (const row of sendable) {
        const token = generateToken();
        await Reminder.update({ tokenHash: this.reviews.hashToken(token), tokenRetiredAt: null }, { where: { id: row.id } });
        tokens.set(String(row.id), token);
      }
      const staff = await this.reviews.staffById(sendable.map((r) => String(r.staffId)));
      const base = this.reviews.baseUrl();
      const links = sendable
        .map((r) => ({ technicianName: this.reviews.staffDisplayName(staff[String(r.staffId)]), url: reviewUrl(base, tokens.get(String(r.id)) as string) }))
        .sort((a, b) => a.technicianName.localeCompare(b.technicianName));
      const expiresAt = sendable.map((r) => new Date(r.invitation.expiresAt).getTime()).sort((a, b) => a - b)[0];
      const final = Number(sendable[0].reminderNumber) === 2;
      const mail = renderReminderEmail({
        customerName: appointment.customer?.firstName || '',
        appointmentDate: appointment.startTime || appointment.appointmentDate,
        services: this.reviews.serviceNames(appointment),
        links,
        expiresAt: new Date(expiresAt),
        final,
        timeZone: this.timeZone,
      });
      const host = (() => {
        try {
          return new URL(base).hostname || 'beautywithin.local';
        } catch {
          return 'beautywithin.local';
        }
      })();
      const ref = `review-reminder-${sendable[0].id}-${sendable[0].attempts}`;
      const sent = await this.reviews.mailer.send({ to: String(appointment.customer.email).trim(), ...mail, messageId: `<${ref}@${host}>`, entityRef: ref });
      const sentAt = new Date();
      await Reminder.update(
        { status: 'sent', sentAt, lockedUntil: null, lastError: null, stopReason: null, messageId: String(sent.messageId).slice(0, 250) },
        { where: { id: sendable.map((r) => r.id) } },
      );
      out.sent = sendable.length;
      this.app.logger.info('customer-reviews: review reminder sent', { reminders: sendable.map((r) => String(r.id)), reminderNumber: sendable[0].reminderNumber });
      await this.notify(sendable, appointment, staff).catch((error) =>
        this.app.logger.warn('customer-reviews: reminder notification failed', { reason: sanitizeError(error) }),
      );
    } catch (error) {
      const message = error instanceof ReviewError ? error.message : sanitizeError(error);
      await Reminder.update({ status: 'failed', lockedUntil: null, lastError: message }, { where: { id: sendable.map((r) => r.id) } });
      out.failed = sendable.length;
      out.message = message;
      this.app.logger.warn('customer-reviews: review reminder failed', { reminders: sendable.map((r) => String(r.id)), reason: message });
    }
    return out;
  }

  // ------------------------------------------------------------------ staff actions

  /** Retry a failed reminder now (Admin/Manager; Receptionist only when allowed in the settings). */
  async retry(reminderId: unknown, userId: unknown) {
    const row = await this.repo(REMINDERS).findOne({ filterByTk: reminderId as any, except: ['tokenHash'] });
    if (!row) throw new ReviewError('not_found', 'Reminder not found.', 404);
    if (row.get('status') !== 'failed') throw new ReviewError('not_failed', 'Only a failed reminder can be retried.', 409);
    if (Number(row.get('attempts') || 0) >= MAX_TOTAL_ATTEMPTS) throw new ReviewError('too_many_attempts', `This reminder was already attempted ${MAX_TOTAL_ATTEMPTS} times.`, 409);
    const settings = await this.settings();
    const outcome = await this.sendGroup([String(row.get('id'))], { trigger: 'retry', settings, now: new Date(), manual: true, userId: str(userId) });
    return this.describeOutcome(outcome);
  }

  /**
   * Send the next reminder of an invitation now instead of waiting for its scheduled time (Admin/Manager).
   * Still at most two reminders per invitation, and the same eligibility checks apply.
   */
  async sendNext(invitationId: unknown, userId: unknown) {
    const invitation = await this.repo(INVITATIONS).findOne({ filterByTk: invitationId as any, except: ['tokenHash'] });
    if (!invitation) throw new ReviewError('not_found', 'Invitation not found.', 404);
    if (invitation.get('deliveryStatus') !== 'sent') throw new ReviewError('not_emailed', STOP_MESSAGES.not_emailed, 409);
    await this.scheduleFor([invitation.toJSON()], new Date(invitation.get('sentAt')));
    const rows = (await this.repo(REMINDERS).find({ filter: { invitationId: String(invitationId) }, sort: ['reminderNumber'], except: ['tokenHash'] })).map((r: any) => r.toJSON());
    const next = rows.find((r: any) => r.status === 'scheduled' || r.status === 'failed');
    if (!next) throw new ReviewError('max_reminders', 'Both reminders for this invitation were already sent or stopped.', 409);
    if (rows.some((r: any) => r.status === 'sending')) throw new ReviewError('in_progress', 'A reminder for this invitation is being sent right now.', 409);
    const settings = await this.settings();
    const outcome = await this.sendGroup([String(next.id)], { trigger: 'manual', settings, now: new Date(), manual: true, userId: str(userId) });
    return this.describeOutcome(outcome);
  }

  private describeOutcome(o: { sent: number; failed: number; cancelled: number; claimed: number; message: string }) {
    if (o.sent) return { status: 'sent' };
    if (o.failed) return { status: 'failed', message: o.message };
    if (o.cancelled) return { status: 'cancelled', message: o.message };
    return { status: 'in_progress', message: 'Another send of this reminder is in progress.' };
  }

  // ------------------------------------------------------------------ in-app notifications

  /** Ensures an in-app message channel exists for the reminder notifications (reuses an existing one). */
  async ensureInAppChannel(): Promise<string | null> {
    const repo = this.db.getRepository('notificationChannels');
    if (!repo) return null;
    const existing = await repo.findOne({ filter: { notificationType: 'in-app-message' }, sort: ['createdAt'] });
    if (existing) return String(existing.get('name'));
    await repo.create({ values: { name: IN_APP_CHANNEL, title: 'In-app messages', notificationType: 'in-app-message', options: {}, description: 'CRM notifications (review reminders)' } });
    return IN_APP_CHANNEL;
  }

  /** Users who receive reminder notifications: Admins, plus Managers when enabled. Never Staff or Member. */
  async notificationRecipients(settings: ReminderSettings): Promise<number[]> {
    const roles = ['admin', ...(settings.notifyManagers ? ['manager'] : [])];
    const rows = await this.repo('rolesUsers').find({ filter: { roleName: { $in: roles } } });
    return Array.from(new Set(rows.map((r: any) => Number(r.get('userId'))).filter((id) => Number.isFinite(id))));
  }

  /** Link to the reminder on the Customers → Customer Reviews tab (the management page). */
  async managementUrl(invitationId: unknown) {
    const routes = (await this.repo('desktopRoutes').find({ filter: { title: REVIEWS_TAB_TITLE, type: 'tabs' } })).map((r: any) => r.toJSON());
    for (const tab of routes) {
      const page = tab.parentId ? await this.repo('desktopRoutes').findOne({ filterByTk: tab.parentId }) : null;
      if (page && page.get('schemaUid') && tab.schemaUid) return `/admin/${page.get('schemaUid')}/tab/${tab.schemaUid}?reviewInvitation=${encodeURIComponent(String(invitationId))}`;
    }
    return `/admin?reviewInvitation=${encodeURIComponent(String(invitationId))}`;
  }

  /** One in-app notification per sent reminder email; never twice (notifiedAt compare-and-set). */
  private async notify(sendable: any[], appointment: any, staff: Record<string, any>) {
    const ids = sendable.map((r) => r.id);
    const key = `review-reminder:${ids[0]}`;
    const [won] = await this.model(REMINDERS).update({ notifiedAt: new Date(), notificationKey: key }, { where: { id: ids, notifiedAt: null } });
    if (!won) return;
    const settings = await this.settings();
    const receivers = await this.notificationRecipients(settings);
    if (!receivers.length) return;
    const channelName = await this.ensureInAppChannel();
    const manager: any = this.app.pm.get(PluginNotificationManagerServer as any);
    if (!channelName || !manager?.send) return;
    const { title, content } = renderNotification({
      customerName: personName(appointment.customer) || 'Customer',
      appointmentStart: appointment.startTime || appointment.appointmentDate,
      technicianNames: sendable.map((r) => this.reviews.staffDisplayName(staff[String(r.staffId)])),
      reminderNumber: Number(sendable[0].reminderNumber),
      status: 'Sent',
      timeZone: this.timeZone,
    });
    const url = await this.managementUrl(sendable[0].invitationId);
    await manager.send({
      channelName,
      triggerFrom: 'customer-review-reminders',
      message: { title, content, options: { url, reminderKey: key } },
      receivers: { type: 'userId', value: receivers },
    });
    // Best effort: record the in-app message ids (the channel may deliver through a queue).
    const messages = this.db.getModel('notificationInAppMessages');
    if (messages) {
      const recent = await messages.findAll({ where: { channelName, title }, order: [['receiveTimestamp', 'DESC']], limit: 50 });
      const mine = recent.filter((m: any) => (m.get('options') || {}).reminderKey === key).map((m: any) => String(m.get('id')));
      if (mine.length) await this.model(REMINDERS).update({ notificationIds: mine }, { where: { id: ids } });
    }
  }

  // ------------------------------------------------------------------ management page

  /**
   * Invitations with their initial email and reminder status, for the Customer Reviews page. Never returns token
   * hashes or links. `invitationId` narrows to one invitation (notification link).
   */
  async list(params: { page?: unknown; pageSize?: unknown; status?: unknown; invitationId?: unknown }) {
    const page = Math.max(1, Math.floor(Number(params.page) || 1));
    const pageSize = Math.min(100, Math.max(1, Math.floor(Number(params.pageSize) || 20)));
    const filter: any = { channel: 'email' };
    if (params.invitationId) filter.id = String(params.invitationId);
    const status = String(params.status || 'all');
    if (status !== 'all') {
      const reminderStatus = { pending: ['scheduled', 'sending'], failed: ['failed'], sent: ['sent'], stopped: ['cancelled', 'superseded'] }[status];
      if (!reminderStatus) throw new ReviewError('bad_status', 'Status filter must be all, pending, failed, sent or stopped.');
      const ids = (await this.repo(REMINDERS).find({ filter: { status: { $in: reminderStatus } }, fields: ['invitationId'] })).map((r: any) => String(r.get('invitationId')));
      filter.id = filter.id ? (ids.includes(filter.id) ? filter.id : '-1') : { $in: ids.length ? Array.from(new Set(ids)) : ['-1'] };
    }
    const [rows, count] = await this.repo(INVITATIONS).findAndCount({ filter, sort: ['-createdAt'], offset: (page - 1) * pageSize, limit: pageSize, except: ['tokenHash'] });
    const invitations = rows.map((r: any) => r.toJSON());
    const ids = invitations.map((i: any) => String(i.id));
    const reminders = ids.length ? (await this.repo(REMINDERS).find({ filter: { invitationId: { $in: ids } }, except: ['tokenHash'], sort: ['reminderNumber'] })).map((r: any) => r.toJSON()) : [];
    const reviews = ids.length ? (await this.repo(REVIEWS).find({ filter: { invitationId: { $in: ids } }, fields: ['invitationId', 'status', 'rating', 'submittedAt'] })).map((r: any) => r.toJSON()) : [];
    const lookup = async (collection: string, list: string[], fields: string[]) => {
      const unique = Array.from(new Set(list.filter(Boolean)));
      if (!unique.length || !this.db.getCollection(collection)) return {} as Record<string, any>;
      const found = await this.repo(collection).find({ filter: { id: { $in: unique } }, fields });
      return Object.fromEntries(found.map((x: any) => [String(x.get('id')), x.toJSON()]));
    };
    const [customers, appointments, staff] = await Promise.all([
      lookup('customers', invitations.map((i: any) => String(i.customerId)), ['id', 'firstName', 'lastName']),
      lookup('appointments', invitations.map((i: any) => String(i.appointmentId)), ['id', 'startTime', 'appointmentDate', 'status']),
      lookup('staff', invitations.map((i: any) => String(i.staffId)), ['id', 'firstName', 'lastName']),
    ]);
    const now = Date.now();
    const shapeReminder = (r: any) => ({
      id: String(r.id),
      reminderNumber: r.reminderNumber,
      status: r.status,
      scheduledAt: r.scheduledAt,
      sentAt: r.sentAt,
      attempts: r.attempts,
      lastAttemptAt: r.lastAttemptAt,
      trigger: r.trigger,
      stopReason: r.stopReason,
      stopMessage: r.stopReason ? STOP_MESSAGES[r.stopReason as StopReason] || r.stopReason : null,
      lastError: r.lastError,
      notified: !!r.notifiedAt,
    });
    return {
      count,
      page,
      pageSize,
      rows: invitations.map((inv: any) => {
        const mine = reminders.filter((r: any) => String(r.invitationId) === String(inv.id)).map(shapeReminder);
        const review = reviews.find((r: any) => String(r.invitationId) === String(inv.id));
        const sent = mine.filter((r) => r.sentAt).sort((a, b) => new Date(b.sentAt).getTime() - new Date(a.sentAt).getTime());
        const next = mine.filter((r) => ['scheduled', 'failed', 'sending'].includes(r.status)).sort((a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime())[0];
        const appointment = appointments[String(inv.appointmentId)];
        return {
          invitationId: String(inv.id),
          appointment: appointment ? { id: String(appointment.id), startTime: appointment.startTime, appointmentDate: appointment.appointmentDate, status: appointment.status } : { id: String(inv.appointmentId) },
          customer: { id: String(inv.customerId), name: personName(customers[String(inv.customerId)]) || 'Deleted customer' },
          technician: { id: String(inv.staffId), name: personName(staff[String(inv.staffId)]) || 'Technician' },
          review: review ? { status: review.status, rating: review.rating, submittedAt: review.submittedAt } : null,
          invitation: {
            state: invitationState(inv, now),
            deliveryStatus: inv.deliveryStatus,
            sentAt: inv.sentAt,
            expiresAt: inv.expiresAt,
            sendAttempts: inv.sendAttempts,
            lastSendError: inv.lastSendError,
          },
          first: mine.find((r) => r.reminderNumber === 1) || null,
          final: mine.find((r) => r.reminderNumber === 2) || null,
          lastReminderSentAt: sent[0]?.sentAt || null,
          nextReminderAt: next && !review && invitationState(inv, now) === 'active' ? next.scheduledAt : null,
          errors: [inv.lastSendError, ...mine.map((r) => r.lastError)].filter(Boolean),
        };
      }),
    };
  }
}
