# Online booking page (`/booking`)

Customers book appointments on a public page with no account. The page uses the CRM's own data: services, prices,
durations, technicians, the employee ↔ service assignments, shifts, leave, existing appointments and business hours.
Nothing is copied or hard-coded.

| Page | Legacy client (this app's entry mode) | Modern client |
|---|---|---|
| Booking | `/booking` | `/v/booking` |
| Manage a booking (link from the confirmation) | `/booking/manage#t=…` | `/v/booking/manage#t=…` |

To link from beautywithinchicago.com, use `https://<portal host>/booking`.

## 1. Architecture audit (what the booking page reuses)

| Area | Existing piece | How the booking page uses it |
|---|---|---|
| Services | `services` (86 active), `serviceCategories`, `listedInCategories`, `serviceType`, `availableDays/From/Until` | The catalog is read live. Shows the name, description, category tabs, duration, price and promotion days/dates. |
| Technicians | `staff` (`active`), `staffServices` (staff ↔ services) | Only active staff who perform **every** selected service are offered. |
| Availability | `@parlour/plugin-appointment-availability` (shifts, schedule overrides, leave, overlap checks, staff row locks, Sunday-only rules) | Extended (below). It is still the one engine for every booking path. |
| Business hours | System settings → `options.bwBusinessHours` (7:00 AM – 7:00 PM, America/Chicago, 15-minute step) and the "Appointments: business hours" workflow | Read by the engine. Online slots never fall outside them. |
| Appointments | `appointments` (one `staffId`), `appointmentServices` (`priceAtBooking`, `durationAtBooking`), `notes`, `externalSource/externalId` | Online bookings are normal appointments: `status = scheduled`, `externalSource = online-booking`, `externalId = <reference>`. Service lines store price and duration snapshots. Customer notes go to `appointments.notes`. |
| Customers | `customers` (schema unchanged), `birthMonthDay` hook, "Customers: normalize email" workflow | New customers are created from the form. `birthMonthDay` is derived by the existing CRM hook. |
| Consent | `communication_consent_events` (append-only) → "Consent history: apply to customer" workflow; `communication_suppressions` | Each change is recorded as a consent event (source `form`, evidence `online-booking:<ref>`). The existing workflow sets the flags and timestamps. Active suppressions block a new grant. |
| Reminders | `appointmentReminders` + "Process appointment reminders" (email, every 15 min) + `appointmentReminderSettings.enabledIntervals` | For customers who agreed to reminder emails, one pending row per enabled interval that is still in the future. |
| Email | The NocoBase Email notification channel (as review emails use it) | Confirmation (with an .ics) and verification codes. |
| In-app notifications | Notification manager, in-app channel | "New Online Appointment" for Admin/Manager/Receptionist. The technician gets one without prices. |
| Reviews | "Customer reviews: invite after completed appointment" | Unchanged: online appointments are ordinary appointments, so completing one sends the invitation and reminders as usual. |
| Public routes | Welcome page plugin (`skipAuthCheck` routes), review page pattern (public resource, hashed tokens, rate limits) | The booking pages are added to `@salon/plugin-welcome-page`. |

**Schema limitations found (no schema changes made to existing collections):**

- An appointment has a single technician. When no one technician performs all selected services, the page says
  so and asks the customer to book them separately (decision: no split bookings).
- `services` has no "publicly bookable" flag. Online availability is derived instead: see §3.
- `staff` has no photo or approved public name. The page shows first name + last initial and an initial avatar.

## 2. Decisions recorded

| Question | Decision |
|---|---|
| Services no single technician can combine | Explain and ask to book separately |
| What is bookable online | Regular services, priced promotions and packages (packages at their package price, as on beautywithinchicago.com/book-online; the appointment is the first session). The membership service only for a verified customer whose active membership includes it. Items with no price show "Call to book". |
| Booking management link | View, **cancel** and **reschedule** directly (Phase 13), until 24 hours before the appointment (`changeCutoffHours`); after that the page asks the customer to call. No fees or refunds. |
| Booking window | 2 h minimum notice, 60 days ahead, no buffer, 15-minute steps (editable, §6) |
| Initial status of a new customer | `active` (the customers table has no default and no rule; this matches customers added at the desk) |

## 3. Catalog rules

- Active services only. `mode`:
  - `bookable`: a regular service or promotion with a price (0 allowed) and a duration, performed by at least
    one active technician.
  - `membership`: the membership service, for a verified customer with an active membership (status active,
    within start/end dates) whose benefits include it. Shown as "Included". It is never priced as $0, and its
    `priceAtBooking` stays empty.
  - packages are `bookable` at their **package price** (`packagePrice`, e.g. Body Sculpting Cavitation package
    $400 · 4 sessions). The booking is the first session; `priceAtBooking` holds the package price; the page and
    the email say "package of N sessions (session 1)".
  - `call`: anything without a price (or package price) or duration, and services nobody is assigned to. These
    show "Call to book". **Today only Swedish Massage and Deep Tissue Massage have technicians assigned**, so the
    other services show "Call to book" until they are assigned in Staff / Staff Access.
  - hidden: inactive services, and the membership service for everyone else.
- Skin profile questions appear once when any selected service is in a facial, waxing, brow, lash, makeup or
  body category.

## 4. Availability engine (`plugin-appointment-availability`)

New file `booking-rules.ts` (pure, 14 tests) and new `AvailabilityService` methods:

- `bookingRules()`: business hours + online limits.
- `qualifiedStaff(serviceIds)`: active staff who perform all of the services.
- `bookingAvailability({ serviceIds, staffIds, durationMinutes, from, to })`: start times per date. For each
  technician, uses:
  - shifts and overrides, minus leave;
  - business hours;
  - the interval grid, counted from opening time;
  - minimum notice and maximum advance;
  - service booking days and date windows;
  - existing appointments, except cancelled and no-show;
  - the buffer.

  A start is offered only if the **whole** appointment fits, e.g. 30 + 15 minutes needs 45 consecutive minutes.
- `assertBookingSlot(...)`: the final check inside the booking transaction. It runs all of the above plus the
  existing `assertAvailable` checks (qualification, shifts, leave, overlap).

The engine is shared through `app.appointmentAvailability`. The CRM's own `appointments.beforeCreate` validation
still runs on every online booking.

## 5. Public API (`publicBooking` resource, the only thing open to anonymous users)

All actions are `POST /api/publicBooking:<action>` with a JSON body. Customer verification is sent in the
`X-Booking-Session` header and the management token in `X-Booking-Token`.

| Action | Purpose | Rate limit per IP / 15 min |
|---|---|---|
| `catalog` | Business info, categories, bookable services, the customer-form option lists | 120 |
| `options` | For the selected services: total duration, estimated total, qualified technicians (opaque ids), or why they can't be combined | 300 |
| `dates` | Bookable dates in a month (`technicianId` or `any`) | 300 |
| `slots` | Bookable start times on a date. Which technician is free is not disclosed. | 300 |
| `sendCode` | Email a 6-digit code to a returning customer. Same answer whether or not the email exists. | 5 (+3 per email) |
| `verifyCode` | Code → 30-minute session + prefilled profile | 20 |
| `book` | Create the booking | 10 |
| `manage` | Booking summary for a management link (`canCancel`, `canReschedule`, `cutoffHours`, `mustCall`) | 60 |
| `cancel` | Cancel (optional reason). Idempotent. | 10 |
| `rescheduleOptions` | Dates in a month / times on a date for the same technician, services and length | 60 |
| `reschedule` | Move the appointment to a new time. Idempotent for the same time. | 10 |

Responses never contain internal customer, staff or appointment ids, email/phone of staff, payments or totals
spent. Errors are `{ error: { code, message, fields } }`.

### Creating a booking (`book`)

1. Idempotency key (UUID from the page). A repeat returns the same booking (`alreadyBooked: true`).
2. Honeypot field, then the rate limit.
3. Validate the customer form against the **live** Customers option lists:
   - names, email and phone are required;
   - date of birth is optional, never in the future;
   - enum values exactly as stored;
   - sensitivities de-duplicated;
   - "Other" text is kept only when Other is chosen.

   The public form can't set status, statistics, `birthMonthDay`, internal notes, consent timestamps or
   relationships.
4. Re-read the services: prices, durations, bookable rules and membership eligibility. The technician is
   re-checked. For "Any", the free technicians at that time are tried, least busy that day first.
5. One database transaction:
   - lock the technician (the same staff-row lock the CRM uses);
   - `assertBookingSlot`;
   - create or identify the customer;
   - appointment + service lines with snapshots;
   - online-booking row;
   - consent events;
   - reminder rows.

   A simultaneous booking for the same technician waits for the lock, then fails the check. It gets "this time
   is no longer available" and the page returns to the time step.
6. After commit:
   - in-app notifications (once, compare-and-set on `notifiedAt`);
   - confirmation email (once, on `confirmationSentAt`). It is skipped if the customer has an active email
     suppression.

### Identifying the customer

| Situation | What happens |
|---|---|
| Verified with the email code | Their record. Only fields they changed are updated, and an emptied optional field is cleared. The original referral source is never overwritten. Consent changes become consent events. |
| Not verified, email matches one customer | The appointment is booked for that customer, but **nothing on their record changes**. What they typed is kept on the online-booking row (`submittedDetails`), and the front-desk notification says so. |
| Not verified, no email match | A new customer. If another record has the same phone, the booking is flagged "possible duplicate" in the notification. Records are never merged. |
| The matched customer is `blocked` | A neutral "please call us" message. The status is not revealed. |

## 6. Settings

**Settings → Online booking settings** is the `onlineBookingSettings` collection (one row; Admin can view and
edit it):

| Field | Default | Meaning |
|---|---|---|
| `minNoticeMinutes` | 120 | Earliest bookable start from now |
| `maxAdvanceDays` | 60 | Last bookable date |
| `bufferMinutes` | 0 | Kept free before and after each of the technician's appointments |
| `intervalMinutes` | (empty → business-hours step, 15) | Start-time grid |
| `sendConfirmationEmail` | true | Booking confirmation email |
| `businessName`, `businessPhone`, `businessEmail`, `businessAddress` | BeautyWithin / empty | Shown on the page and in emails. Empty values are not shown. |
| `policyText` | empty | Booking/cancellation policy. When set, it is shown on the review step and customers must tick that they read it. No policy is invented. |
| `changeCutoffHours` | 24 | Customers may cancel or reschedule online until this many hours before the start |
| `appointmentLink` | set to the Appointments → List View record popup | Link in internal notifications; `{id}` → appointment id |

Business hours stay in System settings `bwBusinessHours` (shared with the CRM forms and workflow).

## 7. Security and privacy

- Anonymous users reach only `publicBooking`. `customers`, `appointments`, etc. still return 401.
- `onlineBookings`, `onlineBookingVerifications` and `onlineBookingRequests` are list/get for Admin only.
  `onlineBookingSettings` is list/get/update for Admin. Every other role, and any create/delete, gets 403.
  Token, code, session, email and idempotency hashes are stripped even for Admin.
- Tokens and codes:
  - management tokens are 256-bit, and only the HMAC-SHA256 hash (keyed with `APP_KEY`) is stored;
  - the token sits in the URL fragment, so it isn't sent to servers or in Referer headers;
  - the link expires 30 days after the appointment;
  - codes expire after 10 minutes, allow 5 attempts and are stored hashed;
  - sessions last 30 minutes.
- No customer enumeration: `sendCode` always answers the same; `book` gives the same confirmation for new and
  matched emails.
- Logs never contain request bodies, tokens or codes. Emails go through the channel's transport directly, so
  the management link and codes are not written to notification send logs.
- Pages send `no-referrer`, and the API sends `no-store` and `noindex`.
- Bot protection: a honeypot field and per-IP/per-email rate limits (in memory, per server process).

## 8. RBAC

Role permissions are unchanged. Staff appointment access stays read-only, and the financial guard still hides
prices and revenue from Staff. The technician's in-app notification contains no prices. Member has no CRM access.

## 9. Files

| File | Change |
|---|---|
| `packages/plugins/@parlour/plugin-appointment-availability/src/server/booking-rules.ts` (+ `.test.ts`) | New: booking rules, slot grid, buffer |
| `…/availability-service.ts` | New booking methods; three date helpers exported |
| `…/plugin.ts` | Shares the engine as `app.appointmentAvailability` |
| `packages/plugins/@salon/plugin-welcome-page/src/server/plugin.ts` | Public resource, rate limits, table guard, table creation on start |
| `…/server/booking/core.ts` (+ `__tests__/core.test.ts`), `service.ts`, `mailer.ts`, `rate-limit.ts` | Booking logic |
| `…/server/collections/online-booking*.ts` | `onlineBookings`, `onlineBookingVerifications`, `onlineBookingRequests`, `onlineBookingSettings` |
| `…/client-v2/booking/BookingPage.tsx`, `ManagePage.tsx`, `api.ts`, `styles.ts` | The pages |
| `…/client/index.tsx`, `…/client-v2/plugin.tsx`, route files | `/booking`, `/booking/manage` routes |

Database changes: only the four new tables. They are created on server start if missing; nothing existing is
altered.

## 10. Deployment

1. Pull. No new dependencies.
2. Start or restart the server (`yarn dev`, or `yarn start` in production). The four tables are created on start.
3. Set `APP_PUBLIC_URL` (or `BOOKING_PUBLIC_BASE_URL`) to the public portal URL; links in emails use it. Keep
   `APP_KEY` stable: changing it invalidates outstanding management links.
4. Optional: `BOOKING_EMAIL_CHANNEL` to pick a specific Email channel.
5. As Admin, fill in the business phone, email and address, and a policy if wanted, in Online booking settings.
6. Assign services to technicians (Staff page or Staff Access). Only assigned services can be booked online.

## 11. Test results (2026-11-27, local)

Unit tests (run): `booking-rules.test.ts` 14/14, `booking/__tests__/core.test.ts` 30/30, and the existing
`availability-service.test.ts` 6/6 still passes.

Live (run against the local app, as an anonymous visitor):

| Test | Result |
|---|---|
| Full booking through the page (Deep Tissue, Grace, Sat 10:00) | Booked. Customer created with DOB → `birthMonthDay` 214, referral, skin profile Other + text, sensitivities latex + other + text. Consent events recorded and applied (email reminders + email promotions true, timestamps set). Appointment `scheduled`, `externalSource` online-booking; service line price 140 / 60 min; in-app notices to front desk and the technician (no price); confirmation email sent. |
| Slots after that booking | 9:15–10:45 starts gone; 9:00 and 11:00 kept (whole 60 minutes must fit) |
| Two simultaneous bookings, same technician and time | One booked, the other 409 "no longer available"; no customer left behind by the losing request |
| Same idempotency key again | Same reference, `alreadyBooked: true` |
| Past time, inside 2 h notice, off the 15-min grid, outside the shift, beyond 60 days | All refused (409) |
| Future date of birth; unknown referral / sensitivity values | 400 with the field names |
| 11th booking request within 15 min from one IP | 429 |
| Call-only service selected | 409 "can't be booked online" |
| Services no single technician combines | Explained (`options`) |
| "Any available technician" | Assigned the least-busy free technician |
| Unverified email of an existing customer | Booked for that customer; record unchanged; typed details kept on the booking; screen shows only the typed name and no management link |
| Verification: unknown email / wrong code / bad session | Same generic answer / generic error / 401 |
| Management link: view, reschedule request | Works; request stored, booking marked "change requested", front desk notified |
| Bad or missing management token | 404 generic |
| Reminders | Rows for enabled intervals (48h, 24h, 12h, 2h, 1h) created for a customer who agreed to reminder emails |
| Anonymous `customers:list`, `onlineBookings:list` | 401 |
| staff_test / receptionist_test on booking tables, settings | 403; staff `appointments:create` 403, `payments:list` 403 |
| Layout at 320, 375, 768 px and desktop | No horizontal overflow; sticky bottom bar on mobile; summary sidebar on desktop |

Not run end to end: the positive path of the email code (it needs the code from a real inbox) and the
membership-only service (it needs a verified member). Both are covered by unit tests of their rules.
All test appointments were cancelled afterwards.

## 12. Known limitations

- Rescheduling online keeps the same technician; to change technician the customer calls.
- Reminder rows are created for online bookings only. The reminder processor is email-only, so there are no SMS
  reminders.
- SMS confirmations are queued through the CRM's message delivery, but no SMS gateway is configured yet (the
  workflow's gateway URL is a placeholder), so SMS rows stay queued/failed until Twilio or a gateway is set up.
- Membership usage limits (`includedQuantity`/`usagePeriod`) are not tracked anywhere in the CRM, so they are
  not enforced online; eligibility (active membership including the service) is.
- Rate limits are in memory and per process: a multi-instance deployment needs a shared store.
- No online payment. The structure leaves room for deposits later: an online booking is its own row, and no
  payment records are created.

## 13. Cancellation and rescheduling (Phase 13)

### Audit findings

The Appointments table has no cancellation fields (no cancelled-at, reason, source, actor or previous status).
Decision: **a separate, append-only history table**, `appointmentChangeEvents` (in `@parlour/plugin-crm`); the
Appointments table is unchanged. It records every cancellation, reinstatement and reschedule, from the booking
page or from the CRM:

| Field | Meaning |
|---|---|
| `action` | cancelled / rescheduled / reinstated |
| `source` | customer_booking_page, admin, manager, receptionist, staff, system |
| `actorUserId`, `actorLabel` | CRM user (nickname), or "Customer (online booking page)" |
| `reason` | Customer's optional reason |
| `previousStatus` / `newStatus`, `previousStartTime` / `newStartTime` (+ end), `previousStaffId` / `newStaffId` | Before and after |
| `notifiedAt` | Set once the notifications were sent (prevents duplicates) |

Readable (list/get) by Admin, Manager and Receptionist; nobody can write it through the API; Staff get 403.

### Customer cancellation (`/booking/manage`)

1. "Cancel appointment" opens a confirmation dialog with the details and an optional reason.
2. The server checks the management token, the status (scheduled or confirmed) and the 24-hour cutoff.
3. In one transaction, with the technician's row locked:
   - only `status` changes, to `cancelled` (the stored enum value);
   - the record and its customer, technician, services, payments and membership links stay;
   - the history row is written;
   - pending reminder rows become `cancelled`.
4. After commit (once per change, compare-and-set on `notifiedAt`):
   - in-app notices to Admin, Manager and Receptionist (with source and reason) and to the technician (no prices,
     no reason);
   - the customer's confirmation is queued in **Messages** (`customerMessages`) and sent by the existing "Deliver
     customer messages" workflow: email if `emailTransactionalOptIn`, SMS if `smsTransactionalOptIn`, neither
     if neither (the page confirms on screen);
   - it holds the first name, reference, date/time, services, a link to book again and the business contact, and
     no skin profile.

   A delivery failure stays on the message row (status/error, visible on the Messages page) and never undoes the
   cancellation.
5. Repeating the cancel returns `alreadyCancelled` with no new history row and no new notifications.

The released time is immediately bookable again: cancelled appointments never block availability. Cancelled
appointments are not visits (`visitCount` counts completed only), are not revenue, and never trigger review
invitations or review reminders (those start only from completed appointments). Payments are untouched, and no
refund or fee is applied.

### Customer rescheduling

- "Reschedule" shows a calendar and times for the **same technician, services and length**. The appointment
  itself doesn't block its own new time.
- Confirming updates the **same appointment** (no duplicate), inside a transaction with the technician locked.
  The new time is checked with `assertBookingSlot`, and the CRM's own appointment validation runs too.
- The old time is released, and pending reminders move to the new time. Front desk, technician and customer are
  notified as for a cancellation.
- A time taken in the meantime gives "no longer available".

### CRM changes

The history hook covers cancellations and reschedules made in the CRM by Admin, Manager or Receptionist
(source = their role, actor = their user). It also stops or moves pending reminders for those. Staff still
can't change appointments (403).

### Live test results (2026-11-27)

| Spec test | Result |
|---|---|
| 1–3 Customer cancels own appointment; status cancelled; record kept | Through the dialog: status `cancelled`, customer / technician / service line kept, calendar title struck through |
| 4 Other / invalid link | 404; no change |
| 5 Released slot | The cancelled time was offered again immediately |
| 6–8 Email / SMS by consent | Customer with both consents: email row **sent**, SMS row queued (no SMS gateway configured) |
| 9 Internal notifications | "Online appointment cancelled" to the front desk (source + reason); technician notice without prices |
| 10 Duplicates | A second cancel returned `alreadyCancelled`; one history row, one set of notices |
| 11 Reminders | All five pending reminders → cancelled |
| 12–13 Reviews / activity | Not triggered (reviews only follow completed appointments); `visitCount` unchanged (0) |
| 14 Staff | `appointments:update` 403; history table 403 |
| 15 Delivery failure | SMS not delivered; the cancellation stands |
| 16 Reschedule | Same appointment moved to the new time; old time free, new time taken; reminders recreated for the new time; same-time repeat = no change; moving onto a taken time = 409 |
| Cutoff | Booking 19 h ahead: `mustCall`, cancel and reschedule refused (409) |
| CRM cancellation | Admin cancel recorded with source `admin` and the user |

All test appointments were cancelled afterwards.
