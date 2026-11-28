// Review reminders: schedule, due planning, stop conditions and the reminder email. Pure functions (no NocoBase
// imports), unit-tested in __tests__/reminders.test.ts.
//
// SCHEDULE (docs/customer-reviews.md → Reminders)
//   - Reminders are scheduled only when the initial invitation email was successfully sent (SMTP accepted it),
//     counted from that first successful send – never from appointment completion.
//   - First reminder: 48 hours later; final reminder: 5 days (120 hours) later. Both configurable by an Admin.
//   - At most two reminders per invitation (reminder numbers 1 and 2, unique per invitation in the database).
//   - When both are due at once (the scheduler was down), only the final one is sent; the first is marked
//     "superseded", so a customer never gets two reminders back to back.
//   - Eligibility is checked again immediately before every send (stopReason): a reminder never goes out after a
//     review was submitted, the link was used, revoked or expired, the appointment stopped being completed, or the
//     customer opted out / was suppressed.

import { escapeHtml, cleanName } from './email';
import { DeliveryDecision, invitationState, InvitationLike } from './policy';

export const REMINDER_SUBJECT = "Reminder: We'd love your feedback on your BeautyWithin visit";
export const MAX_REMINDERS = 2;
const HOUR_MS = 60 * 60 * 1000;

export type ReminderSettings = {
  enabled: boolean;
  firstReminderHours: number;
  finalReminderHours: number;
  /** Automatic attempts per reminder before it waits for a manual retry. */
  maxAttempts: number;
  /** Wait between automatic attempts after a failure. */
  retryDelayMinutes: number;
  /** Admins always get the in-app notification; Managers when this is on. */
  notifyManagers: boolean;
  /** Receptionists may retry failed reminders only when an Admin allows it. */
  receptionistCanRetry: boolean;
};

export const DEFAULT_REMINDER_SETTINGS: ReminderSettings = {
  enabled: true,
  firstReminderHours: 48,
  finalReminderHours: 120,
  maxAttempts: 3,
  retryDelayMinutes: 30,
  notifyManagers: true,
  receptionistCanRetry: false,
};

/** Invitations last 7 days; the final reminder must leave the customer time to use the link. */
export const LATEST_FINAL_REMINDER_HOURS = 7 * 24 - 12;
/** A reminder is not sent when the link expires sooner than this. */
export const MIN_REMAINING_MS = 2 * HOUR_MS;

const int = (v: unknown, fallback: number, min: number, max: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const bool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback);

/** Clamps stored or submitted settings to safe values (first < final < link lifetime). */
export function normalizeSettings(raw: Partial<Record<keyof ReminderSettings, unknown>> | null | undefined): ReminderSettings {
  const r = raw || {};
  const d = DEFAULT_REMINDER_SETTINGS;
  const first = int(r.firstReminderHours, d.firstReminderHours, 1, LATEST_FINAL_REMINDER_HOURS - 1);
  const final = int(r.finalReminderHours, d.finalReminderHours, first + 1, LATEST_FINAL_REMINDER_HOURS);
  return {
    enabled: bool(r.enabled, d.enabled),
    firstReminderHours: first,
    finalReminderHours: Math.max(final, first + 1),
    maxAttempts: int(r.maxAttempts, d.maxAttempts, 1, 10),
    retryDelayMinutes: int(r.retryDelayMinutes, d.retryDelayMinutes, 5, 24 * 60),
    notifyManagers: bool(r.notifyManagers, d.notifyManagers),
    receptionistCanRetry: bool(r.receptionistCanRetry, d.receptionistCanRetry),
  };
}

/** The two reminders of one invitation, counted from the first successful send of the invitation email. */
export function reminderSchedule(sentAt: unknown, settings: ReminderSettings) {
  if (sentAt === null || sentAt === undefined || sentAt === '') return [];
  const base = new Date(sentAt as any).getTime();
  if (!Number.isFinite(base) || base <= 0) return [];
  return [
    { reminderNumber: 1, scheduledAt: new Date(base + settings.firstReminderHours * HOUR_MS) },
    { reminderNumber: 2, scheduledAt: new Date(base + settings.finalReminderHours * HOUR_MS) },
  ];
}

export type ReminderStatus = 'scheduled' | 'sending' | 'sent' | 'failed' | 'cancelled' | 'superseded';
export const OPEN_STATUSES: ReminderStatus[] = ['scheduled', 'sending', 'failed'];

export type ReminderRowLike = {
  id: string;
  invitationId: string;
  reminderNumber: number;
  status: ReminderStatus | string;
  scheduledAt: unknown;
  attempts?: number | null;
  lastAttemptAt?: unknown;
  lockedUntil?: unknown;
};

const time = (v: unknown) => (v === null || v === undefined || v === '' ? NaN : new Date(v as any).getTime());

/** Whether the scheduler may (re)try this reminder now. Manual retries bypass the time and attempt limits. */
export function isDue(row: ReminderRowLike, now: number, settings: ReminderSettings): boolean {
  const scheduled = time(row.scheduledAt);
  if (!Number.isFinite(scheduled) || scheduled > now) return false;
  const attempts = Number(row.attempts || 0);
  if (row.status === 'scheduled') return true;
  if (row.status === 'failed') {
    const last = time(row.lastAttemptAt);
    return attempts < settings.maxAttempts && (!Number.isFinite(last) || last + settings.retryDelayMinutes * 60000 <= now);
  }
  if (row.status === 'sending') {
    // A send that crashed: its lock expired and nobody finished it.
    const lock = time(row.lockedUntil);
    return attempts < settings.maxAttempts && (!Number.isFinite(lock) || lock < now);
  }
  return false;
}

/**
 * Decides what to do with the reminders of a set of invitations at `now`: `send` the due ones and mark as
 * `supersede` a first reminder that is due together with (or after) the final one.
 */
export function planDue(rows: ReminderRowLike[], now: number, settings: ReminderSettings) {
  const send: ReminderRowLike[] = [];
  const supersede: ReminderRowLike[] = [];
  const byInvitation = new Map<string, ReminderRowLike[]>();
  for (const r of rows) {
    const list = byInvitation.get(String(r.invitationId)) || [];
    list.push(r);
    byInvitation.set(String(r.invitationId), list);
  }
  for (const list of byInvitation.values()) {
    const first = list.find((r) => Number(r.reminderNumber) === 1);
    const final = list.find((r) => Number(r.reminderNumber) === 2);
    const finalStarted = !!final && (final.status === 'sent' || final.status === 'sending' || isDue(final, now, settings));
    if (first && OPEN_STATUSES.includes(first.status as ReminderStatus) && finalStarted && first.status !== 'sending') {
      supersede.push(first);
    } else if (first && isDue(first, now, settings)) {
      send.push(first);
    }
    if (final && isDue(final, now, settings)) send.push(final);
  }
  return { send, supersede };
}

export type StopReason =
  | 'review_submitted'
  | 'invitation_used'
  | 'invitation_revoked'
  | 'invitation_expired'
  | 'expires_soon'
  | 'not_emailed'
  | 'appointment_ineligible'
  | 'customer_opted_out'
  | 'max_reminders'
  | 'disabled';

export const STOP_MESSAGES: Record<StopReason, string> = {
  review_submitted: 'The customer already submitted a review.',
  invitation_used: 'The review link was already used.',
  invitation_revoked: 'The invitation was revoked.',
  invitation_expired: 'The invitation expired.',
  expires_soon: 'The review link expires too soon for a reminder.',
  not_emailed: 'The initial invitation email was not sent successfully.',
  appointment_ineligible: 'The appointment is no longer completed.',
  customer_opted_out: 'The customer opted out of email, or an email suppression applies.',
  max_reminders: 'The maximum number of reminders was reached.',
  disabled: 'Review reminders are turned off.',
};

/** Why a reminder must not be sent now (and no later reminder either), or null when it may be sent. */
export function stopReason(input: {
  invitation: (InvitationLike & { channel?: string | null; deliveryStatus?: string | null; sentAt?: unknown }) | null | undefined;
  appointmentReviewable: boolean;
  hasReview: boolean;
  emailDecision: DeliveryDecision;
  reminderNumber: number;
  now: number;
}): { reason: StopReason; message: string } | null {
  const stop = (reason: StopReason) => ({ reason, message: STOP_MESSAGES[reason] });
  const inv = input.invitation;
  if (!(input.reminderNumber >= 1 && input.reminderNumber <= MAX_REMINDERS)) return stop('max_reminders');
  if (input.hasReview) return stop('review_submitted');
  if (!inv) return stop('invitation_revoked');
  const state = invitationState(inv, input.now);
  if (state === 'used') return stop('invitation_used');
  if (state === 'revoked') return stop('invitation_revoked');
  if (state === 'expired') return stop('invitation_expired');
  if (time(inv.expiresAt) - input.now < MIN_REMAINING_MS) return stop('expires_soon');
  if (inv.channel && inv.channel !== 'email') return stop('not_emailed');
  if (inv.deliveryStatus !== 'sent' && !inv.sentAt) return stop('not_emailed');
  if (!input.appointmentReviewable) return stop('appointment_ineligible');
  if (input.emailDecision.allowed === false) return stop('customer_opted_out');
  return null;
}

// ---------------------------------------------------------------------------------------------------- email

export type ReminderLink = { technicianName: string; url: string };

const fmtDate = (value: unknown, timeZone: string, withTime: boolean) => {
  const d = new Date(value as any);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: withTime ? undefined : 'long',
    month: 'long',
    day: 'numeric',
    ...(withTime ? { hour: 'numeric', minute: '2-digit' } : {}),
  }).format(d);
};

/**
 * Reminder email: greeting, a short reminder about the completed appointment, the technician(s), the secure
 * link(s) and when the link(s) expire. No marketing content. Every customer- or staff-provided value is escaped.
 * The result carries the review tokens: it is never logged or stored.
 */
export function renderReminderEmail(input: {
  customerName?: string | null;
  appointmentDate?: unknown;
  services?: string[];
  links: ReminderLink[];
  expiresAt?: unknown;
  final: boolean;
  timeZone?: string;
}) {
  const tz = input.timeZone || 'America/Chicago';
  const customerName = cleanName(input.customerName, 'there');
  const links = input.links.map((l) => ({ technicianName: cleanName(l.technicianName, 'your technician'), url: l.url }));
  const single = links.length === 1;
  const visitDate = fmtDate(input.appointmentDate, tz, false);
  const services = (input.services || []).map((s) => cleanName(s, '')).filter(Boolean).slice(0, 5);
  const expires = fmtDate(input.expiresAt, tz, true);
  const technicians = links.map((l) => l.technicianName);
  const who = technicians.length <= 1 ? technicians[0] || 'your technician' : `${technicians.slice(0, -1).join(', ')} and ${technicians[technicians.length - 1]}`;
  const visit = `your ${services.length ? services.join(', ') + ' ' : ''}appointment${visitDate ? ` on ${visitDate}` : ''} with ${who}`;
  const lead = input.final
    ? `This is a last reminder about ${visit}.`
    : `A little while ago we asked how ${visit} went.`;
  const ask = single ? 'If you have a minute, we would love to hear how it went:' : 'If you have a minute, we would love to hear how each of your technicians did:';
  const expiry = expires
    ? `${single ? 'This private link works' : 'These private links work'} once and ${single ? 'expires' : 'expire'} on ${expires} (Central Time).`
    : `${single ? 'This private link works' : 'These private links work'} once and ${single ? 'expires' : 'expire'} soon.`;

  const text = [
    `Hello ${customerName},`,
    '',
    lead,
    'You have not left a review yet, and your feedback really helps our team.',
    '',
    ask,
    '',
    ...links.map((l) => `${l.technicianName}: ${l.url}`),
    '',
    expiry,
    input.final ? 'We will not send another reminder.' : '',
    '',
    'Thank you for choosing BeautyWithin!',
    '',
    'Best regards,',
    'The BeautyWithin Team',
  ]
    .filter((line, i, all) => !(line === '' && all[i - 1] === ''))
    .join('\n');

  const p = (content: string, small = false) =>
    `<p style="margin:0 0 14px;font-size:${small ? 13 : 15}px;line-height:1.6;color:${small ? '#5c4a45' : '#2b1d1a'};">${content}</p>`;
  const button = (l: ReminderLink) =>
    `<tr><td style="padding:6px 0;">` +
    `<a href="${escapeHtml(l.url)}" style="display:inline-block;padding:11px 20px;border-radius:999px;background:#8a4b3c;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;">` +
    `Rate ${escapeHtml(l.technicianName)}</a></td></tr>`;
  const html =
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="referrer" content="no-referrer"><title>${escapeHtml(REMINDER_SUBJECT)}</title></head>` +
    `<body style="margin:0;padding:0;background:#fbf7f3;">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fbf7f3;"><tr><td align="center" style="padding:24px 12px;">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;font-family:system-ui,-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">` +
    `<tr><td style="padding:28px 28px 8px;font-family:Georgia,'Palatino Linotype',serif;font-size:22px;font-weight:600;color:#6e3a2e;">BeautyWithin</td></tr>` +
    `<tr><td style="padding:8px 28px 24px;">` +
    p(`Hello ${escapeHtml(customerName)},`) +
    p(escapeHtml(lead)) +
    p('You have not left a review yet, and your feedback really helps our team.') +
    p(escapeHtml(ask)) +
    `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 14px;">${links.map(button).join('')}</table>` +
    p(escapeHtml(expiry) + (input.final ? ' We will not send another reminder.' : ''), true) +
    p('Thank you for choosing BeautyWithin!') +
    p('Best regards,<br>The BeautyWithin Team') +
    `</td></tr></table></td></tr></table></body></html>`;

  return { subject: REMINDER_SUBJECT, text, html };
}

// ---------------------------------------------------------------------------------------------------- notification

export const NOTIFICATION_TITLE = 'Customer Review Reminder Sent';

/** In-app notification for Admins/Managers. Contains no link to the customer's review page and no token. */
export function renderNotification(input: {
  customerName: string;
  appointmentStart?: unknown;
  technicianNames: string[];
  reminderNumber: number;
  status: string;
  timeZone?: string;
}) {
  const when = fmtDate(input.appointmentStart, input.timeZone || 'America/Chicago', true);
  const label = input.reminderNumber === 1 ? 'First reminder (1 of 2)' : 'Final reminder (2 of 2)';
  const content = [
    'A review reminder was sent for a completed appointment. The customer has not yet submitted a review.',
    '',
    `Customer: ${cleanName(input.customerName, 'Customer')}`,
    `Appointment: ${when ? `${when} (Central Time)` : 'Completed appointment'}`,
    `Technician: ${input.technicianNames.map((n) => cleanName(n, 'Technician')).join(', ') || '—'}`,
    `Reminder: ${label}`,
    `Status: ${input.status}`,
  ].join('\n');
  return { title: NOTIFICATION_TITLE, content };
}
