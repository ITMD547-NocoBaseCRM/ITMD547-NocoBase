// Unit tests for review reminder scheduling, due planning, stop conditions and rendering (no NocoBase needed).
// Run: yarn test:review-reminders
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_REMINDER_SETTINGS as S,
  isDue,
  normalizeSettings,
  planDue,
  reminderSchedule,
  REMINDER_SUBJECT,
  renderNotification,
  renderReminderEmail,
  stopReason,
} from '../core/reminders';

const H = 3600 * 1000;
const T0 = Date.UTC(2026, 10, 20, 18, 0, 0); // invitation email accepted at this time
const allowed = { allowed: true } as const;
const inv = (over: any = {}) => ({ usedAt: null, revokedAt: null, expiresAt: new Date(T0 + 7 * 24 * H).toISOString(), channel: 'email', deliveryStatus: 'sent', sentAt: new Date(T0).toISOString(), ...over });
const row = (n: number, over: any = {}) => ({ id: `r${n}`, invitationId: 'i1', reminderNumber: n, status: 'scheduled', scheduledAt: new Date(T0 + (n === 1 ? 48 : 120) * H).toISOString(), attempts: 0, ...over });

test('schedule: 48 hours and 5 days after the first successful send, two reminders only', () => {
  const s = reminderSchedule(new Date(T0), S);
  assert.deepEqual(s.map((x) => x.reminderNumber), [1, 2]);
  assert.equal(s[0].scheduledAt.getTime() - T0, 48 * H);
  assert.equal(s[1].scheduledAt.getTime() - T0, 120 * H);
  assert.deepEqual(reminderSchedule(null, S), []); // never sent → nothing scheduled
});

test('settings are clamped: first < final < link lifetime', () => {
  const n = normalizeSettings({ firstReminderHours: 200, finalReminderHours: 10, maxAttempts: 99, retryDelayMinutes: 0, enabled: 'yes' as any });
  assert.ok(n.firstReminderHours < n.finalReminderHours && n.finalReminderHours <= 156, JSON.stringify(n));
  assert.equal(n.maxAttempts, 10);
  assert.equal(n.retryDelayMinutes, 5);
  assert.equal(n.enabled, true);
  assert.deepEqual(normalizeSettings(null), S);
});

test('scenario 2 & 3: due at 48 h and 5 days, not before', () => {
  assert.equal(isDue(row(1), T0 + 47 * H, S), false);
  assert.equal(isDue(row(1), T0 + 48 * H, S), true);
  assert.equal(isDue(row(2), T0 + 119 * H, S), false);
  assert.equal(isDue(row(2), T0 + 120 * H, S), true);
  assert.deepEqual(planDue([row(1), row(2)], T0 + 50 * H, S).send.map((r) => r.id), ['r1']);
  assert.deepEqual(planDue([row(1, { status: 'sent' }), row(2)], T0 + 121 * H, S).send.map((r) => r.id), ['r2']);
});

test('both due at once (scheduler was down): only the final is sent, the first is superseded', () => {
  const plan = planDue([row(1), row(2)], T0 + 130 * H, S);
  assert.deepEqual(plan.send.map((r) => r.id), ['r2']);
  assert.deepEqual(plan.supersede.map((r) => r.id), ['r1']);
});

test('scenario 8: failed reminders retry after the delay, up to maxAttempts; sent/cancelled never again', () => {
  const failed = row(1, { status: 'failed', attempts: 1, lastAttemptAt: new Date(T0 + 48 * H).toISOString() });
  assert.equal(isDue(failed, T0 + 48 * H + 10 * 60000, S), false);
  assert.equal(isDue(failed, T0 + 48 * H + 31 * 60000, S), true);
  assert.equal(isDue({ ...failed, attempts: 3 }, T0 + 60 * H, S), false);
  for (const status of ['sent', 'cancelled', 'superseded']) assert.equal(isDue(row(1, { status }), T0 + 60 * H, S), false, status);
});

test('scenario 9: a send in progress is not picked up again until its lock expires', () => {
  const sending = row(1, { status: 'sending', attempts: 1, lockedUntil: new Date(T0 + 48 * H + 5 * 60000).toISOString() });
  assert.equal(isDue(sending, T0 + 48 * H + 60000, S), false);
  assert.equal(isDue(sending, T0 + 48 * H + 6 * 60000, S), true);
  assert.equal(planDue([sending, row(2)], T0 + 48 * H + 60000, S).send.length, 0);
});

test('stop conditions are checked before every send (scenarios 4–7)', () => {
  const base = { invitation: inv(), appointmentReviewable: true, hasReview: false, emailDecision: allowed, reminderNumber: 1, now: T0 + 48 * H };
  assert.equal(stopReason(base), null);
  assert.equal(stopReason({ ...base, hasReview: true })?.reason, 'review_submitted');
  assert.equal(stopReason({ ...base, invitation: inv({ usedAt: new Date().toISOString() }) })?.reason, 'invitation_used');
  assert.equal(stopReason({ ...base, invitation: inv({ revokedAt: new Date().toISOString() }) })?.reason, 'invitation_revoked');
  assert.equal(stopReason({ ...base, now: T0 + 8 * 24 * H })?.reason, 'invitation_expired');
  assert.equal(stopReason({ ...base, now: T0 + 7 * 24 * H - H })?.reason, 'expires_soon');
  assert.equal(stopReason({ ...base, emailDecision: { allowed: false, reason: 'transactional_opt_out', message: '' } })?.reason, 'customer_opted_out');
  assert.equal(stopReason({ ...base, emailDecision: { allowed: false, reason: 'suppressed', message: '' } })?.reason, 'customer_opted_out');
  assert.equal(stopReason({ ...base, appointmentReviewable: false })?.reason, 'appointment_ineligible');
  assert.equal(stopReason({ ...base, invitation: inv({ deliveryStatus: 'failed', sentAt: null }) })?.reason, 'not_emailed');
  assert.equal(stopReason({ ...base, invitation: inv({ channel: 'manual' }) })?.reason, 'not_emailed');
  assert.equal(stopReason({ ...base, reminderNumber: 3 })?.reason, 'max_reminders');
  assert.equal(stopReason({ ...base, invitation: null })?.reason, 'invitation_revoked');
});

test('scenario 10: multi-technician appointment – one email with every outstanding link', () => {
  const mail = renderReminderEmail({
    customerName: 'Ava',
    appointmentDate: new Date(T0).toISOString(),
    services: ['Haircut & Style', 'Manicure'],
    links: [
      { technicianName: 'Marcus Reed', url: 'https://crm.example/review#t=AAA' },
      { technicianName: 'Grace Kim', url: 'https://crm.example/review#t=BBB' },
    ],
    expiresAt: new Date(T0 + 7 * 24 * H),
    final: false,
  });
  assert.equal(mail.subject, REMINDER_SUBJECT);
  assert.match(mail.text, /Hello Ava,/);
  assert.match(mail.text, /Marcus Reed: https:\/\/crm\.example\/review#t=AAA/);
  assert.match(mail.text, /Grace Kim: https:\/\/crm\.example\/review#t=BBB/);
  assert.match(mail.text, /expire on /);
  assert.match(mail.html, /Rate Marcus Reed/);
  assert.doesNotMatch(mail.text + mail.html, /discount|offer|promo|coupon|sale/i); // no marketing
});

test('reminder email escapes names and marks the final reminder', () => {
  const mail = renderReminderEmail({ customerName: '<b>Eve</b>', links: [{ technicianName: 'Tom "T" <x>', url: 'https://x/review#t=Z' }], final: true });
  assert.doesNotMatch(mail.html, /<b>Eve<\/b>/);
  assert.match(mail.html, /&lt;b&gt;Eve&lt;\/b&gt;/);
  assert.match(mail.text, /last reminder/);
  assert.match(mail.text, /We will not send another reminder/);
});

test('in-app notification: required facts, no review link or token', () => {
  const n = renderNotification({ customerName: 'Chizalum Victor', appointmentStart: new Date(T0).toISOString(), technicianNames: ['Marcus Reed'], reminderNumber: 2, status: 'Sent' });
  assert.equal(n.title, 'Customer Review Reminder Sent');
  assert.match(n.content, /A review reminder was sent for a completed appointment\. The customer has not yet submitted a review\./);
  for (const part of ['Customer: Chizalum Victor', 'Technician: Marcus Reed', 'Reminder: Final reminder (2 of 2)', 'Status: Sent', 'Appointment: ']) assert.ok(n.content.includes(part), part);
  assert.doesNotMatch(n.content, /review#t=|http/);
});
