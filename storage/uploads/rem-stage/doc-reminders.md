
## 12. Automated review reminders and in-app notifications

Customers who haven't reviewed after a completed appointment get up to two reminder emails. Admins (and, by
default, Managers) get an in-app NocoBase notification for every reminder sent. This builds on the existing invitation
system: invitations, tokens, the email policy, the SMTP mailer and the review page are unchanged.

### 12.1 Audit (Phase 1)

| Area | Found | Reused |
|---|---|---|
| NocoBase | 2.2.12 | – |
| Email | Email channel "BeautyWithinChicago" (`@nocobase/plugin-notification-email`); review emails go straight through its pooled transport (`ReviewMailer`) so tokens never reach `notificationSendLogs` | Same mailer for reminders |
| In-app | `@nocobase/plugin-notification-in-app-message` enabled (unread/read, per-user inbox, bell icon); no in-app channel existed | Channel `review-reminders-in-app` created on start |
| Scheduling | Schedule-triggered workflows in use ("Process appointment reminders", every 15 min) | Same pattern |
| Invitations | One row per technician, HMAC token hash only, 7-day expiry, delivery outbox with compare-and-set claims | Extended, not changed |
| RBAC | `pm.customer-reviews` (Admin, Manager), `pm.customer-reviews.invitations` (Receptionist), plugin guard on every review resource | Same snippets and guard |

### 12.2 Schedule and stop conditions

- Reminders are scheduled only when the initial invitation email was **accepted by the SMTP server**, counted from that
  first successful send: first reminder +48 hours, final reminder +5 days. Both are configurable by an Admin and
  clamped so the final reminder is at least 12 hours before the 7-day link expiry.
- At most **two reminders per invitation**: reminder numbers 1 and 2, unique per invitation in the database.
- If both are due at once (the scheduler was down), only the final one is sent and the first is marked *Skipped*.
- **Immediately before every send** the reminder is checked again and stopped (*Stopped* with the reason) when:
  a review was submitted, the link was used, revoked or expired (or expires within 2 hours), the invitation email was
  never sent, the appointment is no longer completed, or the customer has no transactional email consent or an active
  suppression (same policy as the invitation email). A stop also cancels the invitation's other open reminder.
- Submitting a review and revoking a link stop open reminders right away; the send-time check still applies.
- **Multi-technician appointments:** reminders that are due for the same appointment are sent as one email with a link
  for every technician not reviewed yet. Technicians who were already reviewed are not mentioned.

### 12.3 Links and tokens

The original token is never stored (only its HMAC), so it can't be put in a reminder. Each reminder email carries a
**new token for the same invitation**, and only its HMAC is stored, in `customer_review_reminders.tokenHash`. A new
token is generated only when a reminder email is actually built, never for scheduling. The **original link keeps
working**. The review page accepts either link and both lead to the same single-use invitation: submitting through one
uses up the other. If staff resend the invitation (new token, as before), every earlier link stops working, reminder
links included (`tokenRetiredAt`). No link or token is written to logs, workflow job results, notifications or the
management page. The worker logs only reminder ids and numbers, and job results only counts. Checked: no
`review#t=` anywhere under `storage/logs`.

### 12.4 Tracking, idempotency and retries

`customer_review_reminders` has one row per invitation and reminder number:

| Field | Meaning |
|---|---|
| invitationId, appointmentId, customerId, staffId, reminderNumber | What the reminder is for |
| scheduledAt, status | Scheduled → Sending → Sent / Failed; Stopped (with stopReason); Skipped (superseded) |
| sentAt, attempts, lastAttemptAt, lastError, trigger | Delivery result; how the last attempt started (schedule, manual, retry) |
| messageId | SMTP message id |
| notifiedAt, notificationKey, notificationIds | The in-app notification (once per reminder email) and its message ids |
| tokenHash (hidden), tokenRetiredAt | Reminder link token HMAC; retired on resend |

- **No duplicates:** a sender claims each reminder with a compare-and-set on (status, attempts) plus a 5-minute lock.
  A retried or duplicated workflow execution, two scheduler runs or two "Send now" clicks can't send the same
  reminder twice. Tested: three simultaneous "Send now" requests → one email, one attempt, one set of notifications.
  Notifications use a second compare-and-set on `notifiedAt`.
- **Failures:** a failed reminder is retried automatically after `retryDelayMinutes` (default 30), up to `maxAttempts`
  (default 3). After that it waits for a manual **Retry** (hard cap of 10 attempts). A send that crashed mid-way is
  picked up again once its lock expires. As with the invitation email, `sent` means the SMTP server accepted the message.
- **Self-healing:** each run also schedules reminders for active, successfully sent invitations that have none (for
  example invitations sent before this feature existed).

### 12.5 Workflow

"**Customer reviews: send due reminders**": schedule trigger, every 15 minutes (`*/15 * * * *`), one node "Send due
review reminders" (`customerReviewReminders`). It's created and enabled by `yarn apply:review-reminders` (idempotent),
which also adds the management block. The node has no settings; its job result holds only counts
(`due, sent, failed, cancelled, superseded, scheduled`). Running it manually from the workflow page is safe. NocoBase
then creates a new workflow version, which is normal.

### 12.6 In-app notifications

When a reminder email is sent, every **Admin** (and **Manager**, while "Notify managers" is on) gets one in-app message
in their NocoBase inbox (bell icon), unread until they open it:

- Title: *Customer Review Reminder Sent*
- Text: *A review reminder was sent for a completed appointment. The customer has not yet submitted a review.*, followed by
  the customer name, appointment date and time, technician(s), reminder (first 1 of 2 / final 2 of 2) and status.
- Link: Customers → Customer Reviews with `?reviewInvitation=<id>`, which narrows the reminder list to that invitation
  and opens its history.

Staff, Receptionist and Member users are never recipients. Inboxes are per user, so nobody can read another user's
messages (`notificationInAppMessages` is refused to non-admins).

### 12.7 Management page (Customers → Customer Reviews → Review reminders)

One row per emailed invitation shows the customer, appointment, technician, review status, initial invitation status,
first and final reminder status (with times; errors and stop reasons on hover), last reminder sent, next scheduled
reminder and delivery errors. The actions are:

- **History:** the full detail of both reminders.
- **Retry:** for a failed reminder.
- **Send now:** sends the next reminder immediately (Admin/Manager). It still allows at most two per invitation and
  applies the same checks.
- **Settings:** editable by Admin, read-only for others. Contains: reminders on/off, first and final delay, automatic
  attempts, wait between attempts, notify managers, and whether Receptionists may retry.

### 12.8 Permissions (enforced on the server)

| Action | Admin | Manager | Receptionist | Staff / Member |
|---|---|---|---|---|
| View reminder status and history (`listReminders`) | ✓ | ✓ | ✓ | – |
| Retry a failed reminder (`retryReminder`) | ✓ | ✓ | only if allowed in settings | – |
| Send next reminder now (`sendReminderNow`) | ✓ | ✓ | – | – |
| View settings (`reminderSettings`) | ✓ | ✓ | ✓ (read-only) | – |
| Change settings (`updateReminderSettings`) | ✓ | – | – | – |
| Reminder tables through the generic API | list/get, never token hashes | same | – | – |
| In-app notification | ✓ | ✓ (setting) | – | – |

Staff still have no financial data and no review management; their own review scores are unchanged.

### 12.9 Tests (2026-11-20, local instance)

Unit tests (`yarn test:review-reminders`, 10/10) cover:
- the 48 h / 5 d schedule (nothing scheduled without a successful send);
- settings clamping;
- due times, superseding, retry delay and limits, and lock expiry;
- every stop condition;
- the consolidated multi-technician email;
- escaping, and no marketing text;
- notification content with no link or token.

Live, with real emails to the test customer:

| # | Scenario | Result |
|---|---|---|
| 1 | Initial invitation sent → reminders scheduled exactly +48 h and +120 h from the send | ✓ |
| 2/3 | Not due before 48 h (workflow run: 0 due); first and final reminders are sent through "Send now" (the 48 h/5 d timing itself is unit-tested) | ✓ |
| 4/5 | Review submitted → open reminders stopped (submission hook + send-time check; unit-tested; the link itself can be tested with a real reminder email) | ✓ (unit) |
| 6 | Revoked link → final reminder *Stopped (invitation revoked)*; "Send now" refused | ✓ |
| 7 | Consent withdrawn → final reminder *Stopped (opted out)*, no email; consent and suppression restored afterwards | ✓ |
| 8 | Failed email retried safely (claim + attempts; unit-tested; manual Retry guarded) | ✓ (unit) |
| 9 | Three simultaneous sends → one email, one attempt, one set of notifications | ✓ |
| 10 | Multi-technician consolidation (one technician per appointment today; unit-tested) | ✓ (unit) |
| 11 | Admin receives the in-app notification (all 6 Admin/Manager users, unread) | ✓ |
| 12 | Staff, Member and Receptionist: no notifications; management actions refused as in 12.8 | ✓ |
| 13 | Notification link opens Customer Reviews with that invitation's reminder history | ✓ |
| 14 | Existing review flow, scores and Staff Performance: RBAC live suite 188/188 | ✓ |

### 12.10 Known limitations

- Reminder emails carry a new link token, so a customer has two working links (original and reminder) until one is
  used, the invitation expires or staff resend it. Both are single-use for the same invitation. Storing the original
  token so it could be re-sent would weaken token security, so it isn't done.
- If the SMTP server accepts a message but the app crashes before recording it, the reminder can be sent once more
  after its 5-minute lock expires (same at-least-once behaviour as invitation emails).
- The scheduler runs every 15 minutes, so a reminder goes out up to 15 minutes after its scheduled time.
- Changing the delays affects reminders scheduled afterwards, not ones already scheduled.
- Appointments have one technician today. Consolidation applies when invitations of one appointment are due together.
- The member-only test account (`rbac_member`) no longer exists. Member denials were checked by switching an Admin
  account to the Member role.

### 12.11 Files

| File | Purpose |
|---|---|
| `src/server/core/reminders.ts` | Schedule, due planning, stop conditions, reminder email, notification text (pure) |
| `src/server/reminder-service.ts` | Scheduling, sending, notifications, management queries |
| `src/server/reminder-instruction.ts`, `src/client/ReviewReminderInstruction*.tsx` | Workflow node (server and editor) |
| `src/server/collections/customer-review-reminders.ts`, `customer-review-reminder-settings.ts` | New tables (created on start) |
| `src/server/service.ts` | Hooks: schedule after a successful send, reminder links on the review page, stop on submit/revoke, retire on resend |
| `src/server/plugin.ts`, `src/constants.ts` | Actions, ACL, workflow node, table/channel setup |
| `src/server/__tests__/reminders.test.ts` | Unit tests |
| `scripts/ui/customer-review-reminders.js` | Management block |
| `scripts/review-reminders/apply-core.js`, `scripts/apply-review-reminders.js` | Workflow and block setup (`yarn apply:review-reminders`) |
