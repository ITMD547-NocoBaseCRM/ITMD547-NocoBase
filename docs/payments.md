# Payments (Stripe)

Online appointment payments, studio payments (cash, payment links) and refunds, built into the CRM plugin
(`@parlour/plugin-crm/src/server/payments`) and the public booking pages (`@salon/plugin-welcome-page`).

**Status: test mode only.** Live payments are refused unless an owner explicitly approves going live
(`PAYMENTS_LIVE_MODE_APPROVED=true` plus an `sk_live_` key and an `https://` `APP_PUBLIC_URL`).

## 1. Architecture audit (before this work)

| Area | Found | Used as |
|---|---|---|
| `payments` (UI collection) | `amount` (double), `status` pending/paid/failed/refunded, `paymentMethod` cash/card/bankTransfer/mobilePayment/other, `paymentType` service/membership/deposit/tip/refund, `paymentDate`, `transactionReference`, `notes`, customer / appointment / customer membership links | Kept as the money ledger. Fields added, nothing renamed or rewritten |
| Refund convention | A refund is a separate row, status `refunded`, **negative** amount | Kept |
| `customers.totalSpent` | Net money collected: `paid` + `refunded` rows (view `customerActivity` and triggers on `payments`) | Unchanged. Online payments and refunds keep it right automatically |
| Appointment total | Sum of `appointmentServices.priceAtBooking` (snapshots) | The authoritative amount payable |
| Appointment statuses | scheduled / confirmed / inProgress / completed / cancelled / noShow | Unchanged. Payment state is a separate field |
| Online booking | Appointment created in a locked transaction; no holds | Pay-online bookings hold the appointment until paid or expired |
| Memberships / packages | `memberships.monthlyPrice`, `customerMemberships`; packages are catalog services (package price + sessions) with no session tracking | Not changed yet (later phases) |
| Statistics | Staff Performance: payments by date. Dashboard "earnings": price snapshots | Unchanged |
| RBAC | Staff: no financial data (server guard). Receptionist: no payments table | Receptionist collects payments only through appointment-scoped actions |

## 2. Configuration

Server environment (`.env`), never in the database or the browser:

| Variable | Purpose |
|---|---|
| `STRIPE_SECRET_KEY` | `sk_test_…` (or a restricted `rk_test_…` key). Live keys are refused without approval |
| `STRIPE_WEBHOOK_SECRET` | `whsec_…`: the Dashboard endpoint's signing secret, or the value printed by `stripe listen` |
| `APP_PUBLIC_URL` | Public origin for Checkout return pages (default `http://localhost:<APP_PORT>`). Must be `https://` in live mode |
| `STRIPE_TERMINAL_LOCATION_ID` | Optional (in-person readers, not implemented yet) |
| `PAYMENTS_LIVE_MODE_APPROVED` | Leave unset until the owner approves live payments |

- **SDK:** the official SDK, `stripe@23.3.0` (dependency of `@parlour/plugin-crm`), with an explicit API version
  `2026-11-18.endive`. Requires Node ≥ 20; the Docker image uses Node 22.
- **Install:** `yarn workspace @parlour/plugin-crm add stripe@23.3.0`, or `yarn install` once `package.json` is pulled.
- **When something is missing:** without the SDK, keys or webhook secret, online payment switches itself off;
  pay-at-studio and cash keep working. Settings → Payment Settings shows what is missing (never the keys).
- **One client:** `payments/provider.ts` creates a single lazy Stripe client per process.

## 3. Schema (created / extended on start; nothing dropped or reset)

**New tables** (plugin collections; closed to the generic collection API for every role):
- `paymentSettings`: approved business policy, one row.
- `paymentAttempts`: one Stripe Checkout per attempt. Amount in cents, appointment, booking, hold flag, checkout id
  (unique), idempotency key (unique), expiry, status created / open / succeeded / expired / failed / cancelled /
  exception.
- `paymentRefunds`: refund requests (pending / succeeded / failed / cancelled), provider refund id (unique),
  requester, reason.
- `paymentWebhookEvents`: `eventKey` = `test|live:<event id>` (unique), status, attempts, sanitized error. No payloads.
- `paymentAuditEvents`: append-only audit of financial actions (actor, action, references, before / after). No
  provider payloads.

**Added to `payments`** (through NocoBase's field repository, so they appear in the collection manager):
- `currency`, `paymentProvider` (manual / stripe);
- `providerCheckoutId`, `providerPaymentIntentId`, `providerChargeId`, `providerRefundId`;
- `processingFee`, `receiptUrl`, `cardBrand`, `cardLast4`;
- `paymentAttemptId`, `refundOfPaymentId`, `idempotencyKey`.

New select options: `paymentMethod` += `onlineCard`, `paymentType` += `package`.

Partial unique indexes stop anything being recorded twice:
- `providerPaymentIntentId` (paid rows);
- `providerRefundId`;
- `idempotencyKey`.

**Added to `appointments`:** `paymentStatus` (not_required / unpaid / pending / partially_paid / paid /
partially_refunded / refunded). It is financial, so it is hidden from Staff by the financial guard.

`onlineBookings` gains `pendingManageToken`: the management token, AES-256-GCM encrypted with `APP_KEY`, kept only
until the confirmation email is sent.

**Rollback:**
- The new tables and columns can be dropped without affecting existing data.
- Existing `payments` rows were not modified.

## 4. How it works

### Amounts

- **Exact money:** everything is integer cents (`payments/money.ts`), converted exactly from the decimal prices.
- **Server-side amounts:** totals come from the appointment's price snapshots. The browser only sends *which*
  option it wants (`full` / `deposit` / `studio`); the server recomputes the amount and checks that the option is
  offered.
- **Deposit:** fixed or percentage, with optional min / max. Never more than the total, and a deposit equal to the
  total is offered as "pay in full". It **is hidden until an approved amount is set** (no amount is approved yet).
- **Never charged:** fully covered (zero-total) bookings are never charged. Bookings with unpriced services can only
  be paid at the studio.

### Pay-online booking

1. Validation is unchanged: services, technician qualification, shift, business hours, availability. The appointment
   is created in the same locked transaction as before, with `onlineBookings.status = awaiting_payment`. The
   appointment itself is the hold: the availability engine and every CRM scheduling check already see it, so nobody
   else can take the time.
2. No reminders or confirmation are sent yet. A `paymentAttempts` row is written, then a Checkout Session is created:
   - payment mode, cards and card wallets only;
   - expires after the configured hold (30 min, Stripe's minimum);
   - idempotency key per attempt;
   - metadata holds internal ids only, no names or health data.
3. The customer pays on Stripe's page. The browser follows only `https://*.stripe.com` URLs. The management link stays
   in the tab's `sessionStorage`; nothing sensitive goes through Stripe's URLs.
4. A verified webhook arrives (`checkout.session.completed` / `async_payment_succeeded`). The server **re-reads the
   session from Stripe** and checks it matches the attempt: amount, currency, environment, reference.
5. Then, in one transaction:
   - lock the attempt and the appointment;
   - write the `paid` payment once;
   - mark the booking `booked`;
   - update `paymentStatus`.

   After commit: reminders, the confirmation email (with amount paid and the remaining balance), staff notices, and
   fee and receipt details from the charge.
6. `/booking/paid?ref=…` asks the server (with the management token) and shows *confirming…* until the payment is
   recorded. It never trusts the redirect itself.

### Not paid in time

- **Expiry:** `checkout.session.expired`, or the one-minute sweep after the hold time (which first re-checks Stripe
  and expires the session), cancels the held appointment (change history: "Online payment – payment not completed in
  time"). The booking becomes `payment_expired`, nothing is charged, and the time is free again.
- **Cancel page:** "Return to payment" (same session while the hold lasts), "Pay at the salon instead" (cancels the
  session and confirms the booking without payment, when the policy allows it), or "Cancel or change".

### Races

- **Paid wins.** Attempt states only move forward, so a late `expired` never undoes a recorded payment.
- **Paid after the hold was released:** the slot is re-checked under the technician lock.
  - Still free: the booking is restored.
  - Taken: the payment is still recorded, nothing is double-booked, the booking becomes `payment_exception`, the
    customer is told the money was received and that the team will contact them, and Admin / Manager are notified.
- **Overpayment:** recorded and flagged for review.

### Webhook: `POST /api/stripe/webhook`

- **Raw body:** a dedicated middleware, before NocoBase's body parser and limited to that path, reads the raw body
  (1 MB cap) and verifies `Stripe-Signature`. Nothing else is changed.
- **Status codes:** invalid signature or malformed request → 400. Valid → stored by `eventKey` (duplicates → 200,
  processed once). Processing error → 500 (Stripe retries; the row stays `failed`).
- **Other environment:** events from the other mode are ignored, so test events can't touch live records.
- **Events handled:**
  - `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`,
    `checkout.session.expired`;
  - `refund.created` / `refund.updated` / `refund.failed`, `charge.refunded`;
  - `charge.dispute.created` / `updated` / `closed` (audit and notice only).

### Studio payments

- `appointmentPayments:summary`: Admin, Manager and Receptionist. Total, paid, refunded, outstanding, payment
  history, open links.
- `appointmentPayments:recordManual`: cash, or a payment taken outside the CRM (needs a reference). Explicit
  confirmation, a submission key (no double entry), at most the outstanding balance, server time, recorded-by. It
  never claims Stripe processed it.
- `appointmentPayments:createLink`: Checkout link for the outstanding balance (or part of it), valid 24 h. It replaces
  older open links, so an obsolete link can't collect again. Pending link amounts count against the balance.

**Front-desk Payments panel** (`scripts/ui/appointment-payments.js`): a JS block in every Appointment details drawer,
added or refreshed by `yarn apply:appointment-payments` (idempotent; `--check` writes nothing); tests:
`yarn test:appointment-payments`. It shows the server's balance (total, paid, refunded, in progress, outstanding) and
the payment history (method, card brand and last four, receipt link), and offers:
- **Record payment** (Receptionist, Manager, Admin): cash, or "other" with a required reference; the amount is
  prefilled with the outstanding balance and the button stays off until "I have received this money" is ticked. One
  submission key per dialog, so a double click or a retry is recorded once.
- **Create payment link**: confirmation first; shows the Stripe link once with a Copy button; a new link replaces the
  old one.
- **Refund** (Manager, Admin; one per received payment): amount (prefilled with what can still be refunded), a
  required reason, the "Does the customer still owe this amount?" answer (no default), and for cash the confirmation
  that the money was returned. Stripe refunds go back to the card.
- Cancelled appointments get no payment buttons; a paid, cancelled appointment shows the refund-review notice. An
  appointment with unpriced services allows cash only and says why.
For Staff the server refuses the summary, and the panel renders nothing. Customers paying a desk link return to
`/booking/paid`, which now says the payment was submitted and shows on the appointment once Stripe confirms it
(the CRM sends no email for link payments).

### Payments overview (Payments page; Admin and Manager)

`scripts/ui/payments-management.js`, placed on the Payments page by `yarn apply:payments-management`
(idempotent; `--check` writes nothing); tests: `yarn test:payments-management`. It is the page's only block: the
earlier generic toolbar, row controls and raw payments table were removed on 2026-12-10 (they duplicated the overview
and allowed adding, editing and deleting payment records without any balance or audit checks). Payments are recorded
from the appointment's Payments panel (or by Stripe); the removed blocks are in
`scripts/backups/payments-page-blocks.backup.json`. Data: `paymentAdmin:report` (Admin / Manager only; logic in `payments/report.ts`).
- Filter row: search, then the date range, status, method and provider dropdowns side by side, and "Clear filters".
  Totals follow. Directly above the table: All / Payments / Refunds switch and the result count on the left;
  **Columns** (choose visible columns; Customer and Amount always shown; remembered per browser), Refresh and
  **Export CSV** on the right.
- Date range (this month by default; today, this week, last month, last 30 days, custom; at most 400 days), payments
  and/or refunds, status, method, Stripe or recorded manually, and search by customer name, email, phone, payment
  reference, card last four, notes or id.
- Totals over the whole filtered result: received, refunded, net, Stripe fees (as reported by Stripe). Received =
  `paid` rows; refunds = negative `refunded` rows; older records that mark a refunded payment itself as `refunded`
  with a positive amount count as received and refunded (net 0) and are listed as refunds. Pending and failed rows
  are listed but not counted.
- Needs attention (independent of the filters): refunds waiting for Stripe, failed refunds (last 30 days), paid
  bookings in exception.
- Table with date, customer, amount, status, method and card (brand and last four only), provider, reference, receipt
  link; expanding a row shows the ids, fee, notes and refund history. **Refund** (same dialog and rules as the
  appointment panel, including "still owed?") on payments with something left to refund.
- **Export CSV**: up to 5,000 rows of the current filters; text cells that look like spreadsheet formulas are
  prefixed with `'`.

### Memberships on Stripe Billing (`payments/memberships.ts`)

Owner decisions (2026-12-10): the desk sends a link (no public sign-up page); cancelling stops future charges and
benefits continue to the end of the paid month, with no refund; a failed monthly charge pauses the membership while
Stripe retries, and the membership is cancelled after the last failed retry; members set up by hand stay manual.

- **Plans** are the existing `memberships` rows (name, `monthlyPrice`, active). The first link for a plan creates a
  Stripe Product and a monthly Price (`memberships.providerProductId` / `providerPriceId`). If the plan's price
  changes, the next link creates a new Price; existing subscribers keep the price they agreed to.
- **Link** (`membershipBilling:createLink`, Receptionist / Manager / Admin): a Stripe Checkout in subscription mode,
  card only, valid 24 h; a new link replaces the customer's older one. Refused if the customer already has a
  membership billed by Stripe (cancel it first to change plans). A **manual member switching** keeps their record
  (same plan) or has it ended (different plan); if they have paid up to a renewal date at least 2 days ahead, the
  first Stripe charge is on that date (no double charge).
- **Recording**: Checkout completion, `customer.subscription.*` and `invoice.paid` all lead to the same membership
  (one per subscription, unique index). Each paid invoice is one `payments` row: `paymentType` membership,
  `onlineCard`, provider stripe, linked by `customerMembershipId`, with the card brand / last four, receipt and fee
  filled from Stripe. Membership payments appear on the Payments page and can be refunded like other card payments.
- **Status**: Stripe active/trialing = active; past_due/unpaid = paused (with `lastPaymentFailedAt`, and Admin /
  Manager get "Membership payment failed"); canceled = cancelled with `endDate`. `renewalDate` follows Stripe's
  current period end; `cancelAtPeriodEnd` shows a pending cancellation (`membershipBilling:cancel` / `resume`).
- **Customer profile panel** "Membership billing" (`scripts/ui/customer-membership-billing.js`,
  `yarn apply:membership-billing`, tests `yarn test:membership-billing`): memberships with plan, status, billing
  (Automatic / Paid at the desk), next charge or end date, failed-payment notice; create a link (plan + monthly
  price, confirmation, link shown once with Copy); Cancel at end of month / Keep membership. Hidden for Staff.
- **Stripe Dashboard (sandbox, then live)**: Billing → Revenue recovery → Retries: keep Smart Retries, and set
  "If all retries for a payment fail" to **cancel the subscription**. Customer emails: turn on emails for failed
  payments (so the customer can update the card) and successful payments / receipts if wanted.
- **Customer portal** (owner decisions): the desk's **Portal link** button (Receptionist, Manager, Admin; Stripe-billed
  memberships only) makes a link valid for **7 days**; a new link replaces the old one, and only a SHA-256 hash of the
  token is stored (`portalTokenHash`, `portalTokenExpiresAt`). `GET /api/membership/portal?token=…` needs no sign-in:
  it checks the token, makes sure every active plan has a Stripe price, keeps one Stripe portal configuration
  (`metadata.bw_key=bw-crm-portal-v1`) and redirects to a fresh Stripe portal session; an invalid, replaced or
  expired link shows a short page asking for a new link. In the portal the member can update the card, see and
  download receipts, cancel at the end of the paid month (no proration) and switch plans (Stripe's standard proration
  on the next bill). Changing name or address is off. Stripe returns them to `/booking/paid?portal=1` ("All set").
  A plan switch arrives as `customer.subscription.updated`; the CRM follows the subscription's price to the matching
  plan and audits `membership_plan_changed`. No customer account is created.
- **Not built**: a public sign-up page, pausing collection on request, membership benefits usage tracking.

### Package credits (`payments/packages.ts`)

- **Setup (Admin or Manager):** Settings → Payment Settings → Packages. Each package service (`services.isPackage`) gets the services its credits can be used for (`packageCreditServiceIds`) and an optional validity in months (`packageValidityMonths`, 1–120; empty = no expiry). A package without services cannot be sold. No services or expiries were chosen for the owner: the existing packages start "Not set up".
- **Selling (desk; Admin, Manager, Receptionist):** customer profile → **Packages** panel. *Cash received* needs the money-received confirmation and an idempotency key (a double click records one sale). *Send payment link* creates a pending purchase and a Stripe Checkout link (`paymentAttempts.purpose = package_purchase`); the purchase becomes active only from the verified webhook / sweep, with the amount checked against the server price. Each sale writes one `payments` row (`paymentType = package`, `packagePurchaseId`), so revenue is counted once, at sale.
- **Using a credit:** appointment drawer → Payments → *Package credits*. A credit can cover a booked line whose service is one of the package's services, while the purchase is active, unexpired and has credits left. A covered line is shown as "Covered by package credits" and is not owed (`coveredCents`); no second revenue row is written. One active use per line (unique index `package_credit_uses_line_uq`).
- **Giving a credit back** needs a reason. Cancelling an appointment gives its credits back automatically. **No-shows:** the credit stays used unless the staff member gives it back (owner decision: staff choose each time).
- **Refund of a package sale:** management decides the amount; the remaining credits are removed when the refund completes (`onPackageRefunded`). The "still owed?" question applies only to appointment payments.
- **Expiry:** the sweep marks purchases past `expiresAt` as expired; their unused credits cannot be used.
- Staff get 403 on every `packageCredits:*` action; only Admin and Manager can change the setup.

### Revenue breakdown (Statistics → Earnings; Admin and Manager)

- `paymentAdmin:revenue` (`payments/revenue.ts`) takes a preset (`thisMonth`, `lastMonth`, `last3`, `thisYear`) or business dates `start`/`end` (at most 366 days). The salon time zone and currency come from system settings (`bwBusinessHours.timeZone`, default America/Chicago; `bwStatistics.currency`, default USD). It returns amounts and counts only: totals (received, refunded, net, Stripe fees, fees not known yet, net after fees), net by category (services and deposits, tips, memberships, packages, other), by payment method (card online, card at the desk, cash, mobile payment, bank transfer, other), and per day (ranges up to 62 days) or per month. Receptionist and Staff get 403.
- **One money rule** (`moneyOf`), used by this breakdown, the Payments overview totals and the Statistics blocks: `paid` positive = received; type `refund` or a negative amount (status `paid` or `refunded`) = money returned; an older `refunded` positive payment = received and returned (net 0); `pending` / `failed` = no money. A refund is counted under the category and method of the payment it returns (`refundOfPaymentId`), else its own links.
- **Fixes (Dec 11, 2026):** the Statistics blocks (`BW-STATS`, 7 blocks: Earnings, Client Retention and Staff Performance tabs) counted Stripe and desk refunds (`refunded`, negative) as 0, so earnings stayed too high after a refund; their `bwContribution` now follows the rule above (`yarn apply:revenue-breakdown`; originals in `scripts/backups/statistics-blocks.backup.json`). The Payments overview counted the 5 older sample refund rows (`paid`, type refund, +$100 in total) as money received; they now count, show as Refund with a negative amount, and offer no Refund button.
- UI: `scripts/ui/revenue-breakdown.js` (marker `BW-REVENUE breakdown`), a card below the earnings chart: range presets, five totals, ranked one-hue bars by category and method (hover or focus for received / refunded / net), and a table by day or month. The block reads nothing but `paymentAdmin:revenue`; for other roles it renders nothing.
- **Hour fix (Dec 12, 2026):** the Statistics blocks asked for hour labels with `X-Timezone: +00:00` and read them as UTC, but the app sends the browser's offset instead, so every payment was placed 6 hours early and payments between midnight and 6 a.m. appeared on the previous day (Earnings and Staff Performance). The blocks now read the offset the request was actually sent with (`bwSentOffsetMs`), so the result is right whichever header the server receives. Applied to all 7 blocks with `fixStatsCode` in `scripts/apply-revenue-breakdown.js`. Live check: December 10 $219.00 and December 11 $49.00 (the 12:22 a.m. membership), the same as the revenue breakdown; November net $3,673.00 in both. Payment counts can differ by design: the breakdown counts an older payment marked refunded in full as received and refunded, the earnings chart leaves it out; net is the same.

### Add payment (Payments overview; Admin and Manager)

- **Add payment** (above the table) records money received outside Stripe: cash, card at the desk (a terminal not connected to the CRM), bank transfer, mobile payment or other (a reference is required for other). It replaces the old "Add Transaction" button of the raw payments table removed on Dec 10; existing payments are never edited or deleted here, refunds go through Refund.
- The form: customer (search by name, email or phone), what it is for (service, deposit, tip, other), the appointment (required for service and deposit, optional for a tip; each shows what is still due, cancelled ones cannot take a service payment), amount (pre-filled with the balance), method, date and time received (not in the future, at most 400 days back), reference, notes, and the "money was received" confirmation.
- Server: `paymentAdmin:recordPayment` (one record per dialog through an idempotency key; at most the outstanding balance; updates the appointment's payment status; audit event `manual_payment_recorded`) and `paymentAdmin:recordPaymentOptions` (customer search, a customer's last 25 appointments with their balance). Receptionist and Staff get 403; the desk keeps recording appointment payments from the appointment drawer.
- **Tips never pay down an appointment balance** (they are excluded from the appointment summary), so a tip cannot make a service look paid.
- The date filter also offers **Last 3 months** and **This year**; it opens on this month, so the older sample payments (August to November) are found with those ranges or custom dates.

### Card disputes (Payments overview; Admin and Manager)

- Stripe's `charge.dispute.*` events (already in the `stripe listen` command above) are stored in `paymentDisputes` (`payments/disputes.ts`): amount, reason, status, evidence deadline, Stripe's dispute fee (from the dispute's balance transactions), linked to the disputed payment by charge or payment intent. Stripe can send a dispute before the payment itself is recorded; it is linked as soon as the payment is (`linkPending`, also run before the list is shown).
- **Owner decisions (Dec 12, 2026):** a **lost** dispute is money returned: one negative `payments` row (status refunded, type `dispute`, `refundOfPaymentId` = the disputed payment), so revenue matches the bank and the amount counts under the original category; the dispute fee is on that row and counted with the Stripe fees. A **won** dispute changes no money. **Admin and Manager** get an in-app notice for a new dispute and for each outcome. The disputed payment itself is never changed; on an appointment, the lost amount shows as owed again.
- The Payments overview shows a red warning while a dispute needs a response (customer, amount, reason, deadline, **Respond in Stripe**) and a "Show disputes" list (status, days left, result, Stripe link). Evidence is submitted in the Stripe Dashboard; never send customer health information.
- A payment under an open or lost dispute shows "Disputed: …" instead of a Refund button, and `paymentAdmin:refund` refuses it (409 `disputed`) from any screen; after a won dispute it can be refunded again.

### Payout reconciliation (Payments overview; Admin and Manager)

- Stripe payouts to the bank are stored in `paymentPayouts` (`payments/payouts.ts`) from `payout.*` events and from **Sync with Stripe** on the Payments page (payouts created in the last 90 days, read again). For automatic payouts Stripe lists what each payout contains (balance transactions, up to 2,000 per payout, in `paymentPayoutLines`); manual payouts are not itemized by Stripe.
- Each line is matched: a charge to the CRM payment with that charge id, a refund to the refund row with that Stripe refund id, a dispute adjustment to the stored dispute; Stripe fees and other adjustments are shown, not matched. A payment, refund or dispute line with no CRM record is **"not in the CRM"** (money in Stripe the CRM does not know about). A payout whose lines don't add up to its amount is flagged. Lines are matched again on every sync, so a payment recorded later is picked up. Reading payouts never changes payments.
- A **failed** payout notifies Admin and Manager (Stripe returns the money to the balance; fix the bank details in Stripe).
- Payments page: **Show payouts to the bank** lists the payouts arriving in the chosen date range (arrival date, amount, status, payments, refunds, disputes, Stripe fees, check, Stripe link); each payout opens to its lines with the customer and whether it was found in the CRM. Receptionist and Staff get 403 (the section is hidden).

### Card readers (Stripe Terminal, server-driven)

- **Owner decisions (Dec 13, 2026):** Admin, Manager and Receptionist can charge on a reader (Staff cannot); Admin and Manager set readers up. Built and tested with Stripe's simulated reader; a real reader (e.g. WisePOS E / S700) is registered with the code it shows.
- **Setup** (Settings → Payment Settings → Card readers): readers belong to a Stripe Terminal location, which needs the salon's name and address (entered once for the first reader, or `STRIPE_TERMINAL_LOCATION_ID`). "Add simulated reader" exists in test mode only.
- **At the desk** (appointment → Payments → **Charge on card reader**): choose the reader and amount (the outstanding balance, at most that, at least $0.50). The server creates a card-present PaymentIntent and a payment attempt (source `card_reader`) and sends it to the reader; the dialog follows it every 2 seconds. Approved: recorded once as a card payment (method `card`, provider stripe, with card brand, receipt and Stripe fee), the appointment is updated. Declined or cancelled: nothing is charged and nothing is recorded. In test mode the dialog has **Simulate approved card** / **Simulate declined card**.
- The `payment_intent.succeeded` webhook also records it (closing the browser loses nothing); the minute sweep closes reader payments still waiting after 10 minutes (records them if paid). Amount, currency and test/live mode are checked against the attempt before recording. Reader payments count as **card at the desk** in the revenue breakdown.
- Actions: `cardReaders:setup / addReader` (Admin, Manager), `cardReaders:list / charge / status / cancel / simulateTap` (Admin, Manager, Receptionist).

### Refunds (`paymentAdmin:refund`, Admin and Manager only)

- **Rules:** a reason is required, plus a submission key. At most the payment's remaining refundable amount, counting
  pending refunds, with the payment row locked so concurrent refunds can't exceed it.
- **Stripe:** refund with idempotency key `refund-<id>`. It stays **pending** until Stripe confirms. Then the negative
  `refunded` row is written once and the appointment is updated. A failed refund is kept with its reason and Admin /
  Manager are notified.
- **Cash:** an explicit "money returned" confirmation; no Stripe call.
- **Fees:** not assumed to be returned.
- **Still owed?** Every refund must answer whether the customer still owes the refunded amount
  (`stillOwed`, no default; `paymentRefunds.stillOwed`). **No** (goodwill, discount): once the refund succeeds, the
  amount lowers what the appointment costs, so it is not shown as outstanding again (the panel lists it as "Price
  lowered by refunds"). **Yes** (e.g. a payment taken by mistake): the amount is outstanding again. Either way the
  money figures (paid, refunded, `customers.totalSpent`, revenue) are the same; only the outstanding balance differs.
  Refunds recorded before this question existed count as still owed.

### Cancellations

- **Effect on payment:** cancelling an appointment (customer page or CRM) stops its open checkouts. If money was
  paid, Admin / Manager get a "refund decision needed" notice.
- **No automatic refunds:** this follows the approved policy of management review.

## 5. Roles

| | Admin | Manager | Receptionist | Staff / Member / public |
|---|---|---|---|---|
| Payment Settings (Settings) | edit | edit | – | – |
| Stripe keys | server env only | – | – | – |
| Appointment payment summary, cash, links | ✓ | ✓ | ✓ (that appointment) | – |
| Refunds | ✓ | ✓ | – | – |
| Payment tables via collection API | – | – | – | – |
| Own booking's payments | | | | public customer, with their management link only |

Staff never receive `payments`, `paymentStatus`, prices or spend totals (financial guard, extended with
`appointments.paymentStatus`).

## 6. Local development

1. Install the SDK (§2) and add `STRIPE_SECRET_KEY=sk_test_…` to `.env`.
2. Install the Stripe CLI, then run `stripe login` and
   `stripe listen --forward-to localhost:13000/api/stripe/webhook --events checkout.session.completed,checkout.session.expired,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,charge.refunded,refund.created,refund.updated,refund.failed,charge.dispute.created,charge.dispute.updated,charge.dispute.closed,payout.created,payout.updated,payout.paid,payout.failed,payout.canceled,payment_intent.succeeded,invoice.paid,invoice.payment_failed,customer.subscription.created,customer.subscription.updated,customer.subscription.deleted`
   (current Stripe CLI versions require `--events`; these are the events the CRM handles). Copy the printed `whsec_…` into
   `STRIPE_WEBHOOK_SECRET`.
3. Restart the server. Settings → Payment Settings shows **Connected · Test mode**. Switch on "Accept online payments".
4. Book on `/booking`, choose "Pay in full now", and pay with Stripe's test card `4242 4242 4242 4242` (any future
   date, any CVC).
5. Declines: `4000 0000 0000 0002`. Abandoned checkout: close the page and wait for the hold, or run
   `stripe trigger checkout.session.expired`.

## 7. Production checklist (before any live payment)

- Owner-approved payment, deposit, refund and cancellation policies, entered in Payment Settings.
- Stripe account activated and verified, owned by the business.
- HTTPS deployment with `APP_PUBLIC_URL`.
- Dashboard webhook endpoint `https://<host>/api/stripe/webhook` with the events in §4, and its signing secret.
- End-to-end test-mode runs: payment, expiry, refund, and the race cases.
- Then set the live key and `PAYMENTS_LIVE_MODE_APPROVED=true`.

Using Stripe-hosted Checkout keeps card data off BeautyWithin's servers. It does **not** make the CRM PCI compliant
by itself: complete Stripe's SAQ A, keep the server and accounts secured, and keep secrets out of logs and Git.

## 8. Test results

Executed:
- **Unit tests:** 34 payment tests (money, policy, balances, configuration, service with fake database and fake
  Stripe) and 36 booking tests, all passing. They cover signature rejection, duplicate events, one payment for two
  event types, environment isolation, amount mismatch, unpaid async sessions, retry after a failed webhook, hold
  release, the paid / expired race, late payment with a taken or a free slot, cash limits and duplicate submission,
  refund permissions and limits, pending-until-confirmed refunds, and manual cash refunds.
- **RBAC spec tests** (`scripts/rbac/rbac.test.js`): 10 passing after adding `paymentStatus` to the financial fields.

**Live checks on the running server (2026-12-10, Stripe not configured):** against a pay-at-studio test booking
($139.00), via the API with the receptionist, staff and admin test accounts:
- Schema applied on start without errors; Settings → Payment Settings renders (status "Not configured", webhook URL,
  SDK-missing notice); Settings → Attendance Settings is listed.
- Booking options offer only "pay at studio" while online payments are off; a forced `paymentOption: 'full'` is
  refused (409). Pay-at-studio booking still works.
- Webhook: bad signature → 503 `payments_not_configured`; GET → 405. Payment endpoints without a session → 401.
- Receptionist: desk summary 200; cash without confirmation 422; $30.00 cash 200 (status `partially_paid`, $109.00
  outstanding); same idempotency key again → same payment, `duplicate: true`; $500.00 → 409 (over balance); refund
  403; payment settings 403; `payments` / `paymentAttempts` collection list 403.
- Staff: summary, cash and refund 403; `payments:list` 403; `appointments:list` returns no payment fields
  (receptionist sees `paymentStatus`).
- Admin: refund without reason 422, without confirmation 422; $10.00 manual refund 200 (separate −$10 `refunded`
  row); same key again → `duplicate: true`; $25.00 → 409 ("at most $20.00"). Summary: paid $30, refunded $10, net
  $20, `partially_refunded`; `appointments.paymentStatus` and `customers.totalSpent` ($20.00) match — no double count.
- Cancelling the paid appointment: no automatic refund (net stays $20), further cash refused (409), and Admin
  received the in-app notice "Paid appointment cancelled: refund decision needed".

**Live Stripe test mode (2026-12-10, sandbox account, API 2026-11-18.endive):**
- Three integration bugs found and fixed (commit d35638a): the API version was read through a deep require that
  stripe@23's package exports block; `payment_method_types` was removed from Checkout Sessions in endive (now
  `allowed_payment_method_types: ['card']`); `expires_at` was exactly Stripe's 30-minute minimum (now +2 minutes
  margin; the CRM hold still ends at 30). Both checkout failures released the held slot and returned 502
  `payment_unavailable`, as designed.
- Pay in full ($139.00, booking BW-KEM4XD): the slot was held while the customer paid; test card 4242 paid on Stripe.
  The webhook was **not** delivered (`stripe listen` was not forwarding to this server), so the payment was recorded
  by the expiry sweep, which re-checks the session with Stripe: one `paid` / `onlineCard` / `stripe` row of $139.00
  with fee $4.33, Visa ·4242 and receipt URL; appointment `paymentStatus` `paid`, $0 outstanding; the slot stayed
  booked; staff received "New Online Appointment".

- Webhook delivery (booking BW-XPQGPZ, $25.00): with a stale `STRIPE_WEBHOOK_SECRET` the event was refused
  (400 `invalid_signature`, nothing recorded). After a full restart the event was accepted (200) and recorded one
  $25.00 payment (fee $1.03, Visa ·4242; appointment `paid`). The same event delivered again 29 s later returned 200
  and created no second row.

- Declined card (booking BW-CSYB3V, test card 4000 0000 0000 0002): Stripe showed the decline on its page; nothing was
  recorded in the CRM and the slot stayed held.
- Stripe refund: Admin refunded $10.00 of the $139.00 card payment. Stripe sent `refund.created`, `charge.refunded` and
  `refund.updated` (all answered 200); the CRM holds exactly one −$10.00 `refunded` row linked to the Stripe refund,
  the refund is `succeeded`, the appointment is `partially_refunded` (net $129.00), a further $130.00 is refused (409,
  "at most $129.00"), and `customers.totalSpent` is $174.00 ($20 cash + $129 + $25), with no double count.
- Payment link (booking BW-3ECNVN, $15.00, pay at studio): the receptionist generated the link; paid with 4242; the
  webhook (200) recorded one $15.00 `onlineCard` payment, Visa ·4242, appointment `paid`.

Observed, not yet changed:
- The link payment's Stripe fee was not filled in (fee details are fetched best-effort right after the payment and the
  balance transaction can still be pending). The earlier booking payments have their fee.
- After a partial refund the appointment shows the refunded amount as outstanding again ($10.00). Whether a refunded
  amount is owed again depends on the reason for the refund; this needs a policy decision.
- A customer paying a desk payment link lands on `/booking/paid` without a booking session, so the page keeps saying
  the payment is being confirmed even after it was recorded.

- Front-desk Payments panel (added to the 5 Appointment details drawers): shows the server balance and history for
  the Stripe-paid booking (paid $139.00, refunded −$10.00, Visa ·4242, receipt link, Refund action for Admin); on a
  new pay-at-studio test booking (BW-T9JNP2, $15.00) a $5.00 cash payment recorded through the dialog left
  `partially_paid`, $10.00 outstanding. Unit tests: 9 passing.

- Abandoned checkout (BW-CSYB3V, declined card, then left unpaid): after the 30-minute hold the sweep released it:
  booking `payment_expired`, appointment `cancelled`, no payment rows, nothing charged. The slot was bookable again:
  a later test booking (BW-T9JNP2) took the same technician at the same time.

- "Still owed?" on refunds (test booking BW-T9JNP2, $15.00 with $5.00 cash paid, $10.00 outstanding): a $2.00 refund
  answered **No** through the panel left $10.00 outstanding and showed "Price lowered by refunds −$2.00"; a $1.00
  refund answered **Yes** raised it to $11.00; a refund without an answer was refused (422 `still_owed`). The
  `stillOwed` column was added on restart; existing refunds kept "still owed". `customers.totalSpent` stayed the net
  of money received and returned ($191.00 for the test customer).

- Deposit (Payment Settings set to 20% of the total; the owner kept 20% as the policy afterwards): the booking options
  for a $140.00 service offered "Pay a deposit now" $28.00 / $112.00 later. Booking BW-W2WVZT paid the $28.00 deposit
  with 4242; the webhook (200) recorded one $28.00 `onlineCard` payment, Visa ·4242; the appointment is
  `partially_paid` with $112.00 outstanding, and the front desk can collect the rest (cash or payment link).

All online appointment payment flows have now been executed live in Stripe test mode.
- Payments overview (on the Payments page; the old toolbar and table were then removed as duplicates): December showed received $242.00 (6),
  refunded $23.00 (4), net $219.00, fees $5.36, matching the test payments; 2026 showed 390 rows, 18 refunds (14 older
  refunded sample payments + 4 refunds), net $25,913.00; search "SAMPLE-1001" found the one sample payment;
  Receptionist and Staff get 403; an end date before the start date is refused (422). Tests: 45 server, 7 block.
- Memberships (Stripe test mode, 2026-12-11): the receptionist API listed the three plans for the test customer (Staff
  403). A Silver Glow link ($49.00/month) was paid with 4242: Stripe created the product, monthly price and
  subscription; the membership is active, billed by Stripe, since 2026-12-11, next charge 2027-01-11; one $49.00
  membership payment (Visa ·4242, fee $1.72, receipt) linked to it, also listed on the Payments page. **Bug found
  live:** Stripe's simultaneous events created three membership records for the one subscription (the payment was
  recorded once). Fixed (find-or-create runs one at a time per subscription; regression test fails without the fix);
  the two duplicates were deleted with the owner's approval. The unique index on `providerSubscriptionId` could not
  be created while they existed; it is created on the next server start. "Cancel at end of month" in the profile
  panel set cancel_at_period_end on Stripe (panel: Cancels at period end · Ends Jan 11, 2027, still active);
  "Keep membership" undid it (Next charge Jan 11, 2027).
- Observed: the Stripe fee is missing on some online payments (the $15.00 link payment and the $28.00 deposit). The fee
  is read right after the payment and Stripe may not have the balance transaction yet. Since the membership work, the
  backup check retries missing fees every minute for a week.

### Package credits (December 11, 2026)

- Server tests (container copy of the payment code, vitest): 63/63, including 6 package tests in `service.test.ts` and `packages.test.ts`. Panel tests: `test:packages-panel` 6/6, `appointment-payments` 11/11 (container; device test runs time out).
- Live: on restart the server created `packagePurchases`, `packageCreditUses`, `paymentAttempts.packagePurchaseId`, `payments.packagePurchaseId`, `services.packageCreditServiceIds`, `services.packageValidityMonths`.
- Live role checks: Receptionist summary 200, setup change 403, selling a package that is not set up 422; Staff 403 on summary, sell and setup.
- Packages panel placed in the Customer Profile drawer (block `at7ihtjk3xq`) and shows "No package is ready to sell yet"; the 5 appointment payment blocks run panel v3.
- Setup (owner's choice): "Black Friday 3 Lash Lifts" ($299, 3 sessions) covers Korean Lash Lift and Lash lift and Tint, valid 12 months. Payment Settings shows it as Ready with validity 12; the other four packages show Not set up.
- Payment-link sale to the test customer "Pay Test", paid by the owner with Stripe test card 4242: purchase active, 3 credits, expires Dec 11, 2027; one `payments` row ($299, type package, Visa 4242, receipt, Stripe fee $8.97 filled in by the sweep).
- Test appointment (Korean Lash Lift, $115, Sandra, Dec 21; booked into a test shift noted TEST, both cancelled afterwards): credit offered; Staff use 403; use → covered $115, outstanding $0, status paid, 2 credits left, no payment row for the appointment; second click returned the same use (duplicate).
- Give back without a reason 422; with a reason → 3 credits. Used again → 2; cancelling the appointment returned it automatically ("Appointment cancelled") → 3.
- Refund of the full $299 (Admin, test mode): refund succeeded, a −$299 refund row, purchase Refunded with 0 credits; using a credit from it afterwards 409.
- Payments overview for Dec 11–12 (Pay Test): package $299 and refund −$299 each appear once. The customer profile Packages panel shows the purchase as Refunded with 2 history entries.

### Revenue breakdown (December 11, 2026)

- Server tests (container copy, vitest): 74/74, including `revenue.test.ts` (money rule, categories, refunds attributed to the original, salon-calendar ranges across daylight saving) and the revenue and older-refund cases in `service.test.ts` / `report.test.ts`. Panel tests: `test:revenue-breakdown` 7/7, `payments-management` 10/10.
- Live: breakdown and Payments overview agree for December 1–11 (received $590.00, refunded $322.00, net $268.00, Stripe fees $17.90) and for all of 2026 (net $25,762.00); the fixed earnings chart shows the same December totals. Receptionist and Staff get 403.
- December by category: services and deposits $219.00, memberships $49.00, packages $0.00 (the $299 test sale and its refund); by method: card online $246.00, cash $22.00.
- Added on the three Earnings tabs (blocks `p7svm966cac`, `i9din61p36f`, `1z3eera0k0b`); refund rule fixed in 7 Statistics blocks.

### Add payment (December 11, 2026)

- Server tests (container copy, vitest): 78/78, including 4 for Add payment (roles, validation, once per submission, chosen date, appointment status, tips not counted toward the balance, appointment list). Panel tests: `payments-management` 13/13.
- Live: all 393 payments (August to December) were still in the database; the page had opened on December only. Customer search finds "pay t", "Gabriela Santos", "555-0112" and email parts; Gabriela Santos' appointments are listed with what is due; Receptionist gets 403 on recordPayment. No payment was recorded during the live check.

### Card disputes (December 12, 2026)

- Server tests (container copy, vitest): 84/84, including `disputes.test.ts` and 5 dispute cases in `service.test.ts` (stored and notified once, lost recorded once with the fee and counted in revenue, won changes nothing, a dispute arriving before its payment, refunds blocked while open or lost). Panel tests: `payments-management` 16/16.
- Live: the server created `paymentDisputes` and the `dispute` payment type. The owner paid an $11.00 test link with card 4000 0000 0000 0259; Stripe opened a "fraudulent" dispute (respond by Dec 20, fee $15.00). It arrived before the payment was recorded (found live, fixed by `linkPending`); after the fix it was linked to Pay Test's payment and appointment, and the Payments page showed the warning with the deadline and the Stripe link.
- Not yet run live: the Refund-button change and a lost dispute (accepting the test dispute in Stripe).

### Payout reconciliation (December 12, 2026)

- Server tests (container copy, vitest): 89/89, including `payouts.test.ts` (line kinds, totals, unmatched count) and 3 payout cases in `service.test.ts` (a paid payout stored from its event with payment, refund, dispute, fee and an unknown charge matched or flagged; a payment recorded later matched on the next sync without duplicate lines; failed payout notice; roles). Panel tests: `payments-management` 18/18.
- Live: the server created `paymentPayouts` and `paymentPayoutLines`. After the owner added a test bank account (Dec 13), Stripe's first test payout `po_1UnSxS…` ($163.79, arrival Dec 17, paid) synced on Dec 17: itemized, 6 lines, **all matched**, lines add up to the payout (balanced). Payments $207.00 (4 lines), refund −$10.00, lost dispute −$11.00, Stripe fees $22.21 (card fees $6.21 + dispute fee $15.00).
- Live (disputes, continued): the disputed $11.00 payment shows "Disputed: Needs response" with no Refund button and `paymentAdmin:refund` answers 409 `disputed`. Lost dispute (owner accepted the test dispute in Stripe at 10:29 p.m.): the dispute is `lost` with fee $15.00 and closedAt set; one payments row was written (status refunded, type dispute, −$11.00, processingFee $15.00, refundOfPaymentId = the disputed payment); the original $11.00 payment is unchanged; the appointment shows $11.00 owed again; the revenue breakdown for Dec 12 shows $11.00 received and $11.00 returned under Services and deposits, fees $15.62 (card fee $0.62 + dispute fee $15.00), net after fees −$15.62.

### Card readers (December 13, 2026)

- Server tests (container copy, vitest): 94/94, including `terminal.test.ts` and 4 reader cases in `service.test.ts` (setup roles and location address, approved card recorded once also when the webhook arrives, declined/cancel/offline reader record nothing, card-at-the-desk in revenue). Panel tests: `appointment-payments` 14/14. Payment Settings page type-checks.
- Live: the server added `paymentAttempts.providerReaderId`; after a `yarn dev` restart the Payment Settings page shows Card readers. A simulated reader "Front desk" (simulated WisePOS E) was registered at location Beauty Within Chicago, 1743 W. 18th St, Chicago, IL 60608 (owner's address).
- Found live and fixed: Stripe API 2026-11-18 no longer accepts `payment_method_types` on PaymentIntents; card-present intents now pass `allowed_payment_method_types: ['card_present']` (Stripe changelog 2026-09-30). Card-reader charges report the card under `payment_method_details.card_present`; brand and last four are now read from there too.
- Live results on Pay Test's appointments: approved card for the $10.00 balance, recorded once (card, Stripe, receipt URL), balance $0.00; a $5.00 charge declined on the reader ("Your card was declined.", nothing recorded); a $5.00 charge cancelled while waiting (nothing recorded). Staff 403 on `cardReaders:list`; Receptionist 200 on `list`, 403 on `setup`.
- After the card fix: a $1.00 approved reader charge on Pay Test's other appointment shows Visa 4242, Stripe fee $0.08 and the receipt. The earlier $10.00 reader payment (recorded before the fix) keeps its fee and receipt but no card brand.
- Note for testing: signing in as another user through the same browser (e.g. `auth:signIn` for the test accounts) rebinds the browser's Clerk session and signs the admin out; test other roles in a separate browser profile.

### Membership switch and missed webhooks (December 13–17, 2026)

- Manual → automatic: Tasha Greene's manual Silver Glow membership (paid through Dec 1) got a sign-up link; the owner paid it with 4242. `stripe listen` was not forwarding, so no webhook arrived; the server was also down (restart failure).
- Found and fixed: open links were only checked with Stripe when they expired (24 hours for membership and package links). The sweep now asks Stripe about open links every 5 minutes (after 2 minutes) and, for a membership sign-up, also records the paid first invoice (`e8e7884`; test in `service.test.ts`).
- Result after the server came back (8:47 p.m.): at 8:48 p.m. the sweep converted the existing membership in place (no duplicate): billing Stripe, status active, subscription set, next charge Jan 13, 2027; one $49.00 membership payment recorded with Visa 4242, Stripe fee $1.72 and the receipt.
- Failed monthly charge (Dec 17): Tasha's subscription was switched to Stripe's test card 4000 0000 0000 0341 (attaches, declines when charged) and a $49.00 invoice on her subscription was finalized and charged from the Workbench Shell (`invoice_items create`, `invoices create`, `invoices add_lines`, `finalize_invoice`, `pay`; the API 2026-11-18 needs `billing_cycle_anchor[type]=now` and resetting the anchor without prorations did not invoice). Stripe declined it at 6:02 p.m.; the webhooks arrived at once. Result: membership **paused**, billing status `past_due`, payment problem shown with the failure time; the customer profile says the last monthly payment failed and benefits are paused while Stripe retries; Admin got "Membership payment failed: Tasha Greene's Silver Glow payment of $49.00 failed…"; no payment was recorded. This test invoice was created by hand, so Stripe scheduled no retry and the notice says the membership will be cancelled; on a real renewal Stripe's retry schedule applies (Dashboard → Billing → Manage failed payments: retry, then cancel the subscription).
- Recovery (Dec 17, 6:12 p.m.): the open invoice was paid with a working test Visa (`payment_methods attach pm_card_visa`, `invoices pay … payment_method=…`, and the subscription's default card set back). Result: one $49.00 membership payment recorded (Visa 4242, fee $1.72, receipt); the membership is **active** again, billing `active`, payment problem cleared, next charge still Jan 17, 2027. (Its note shows a one-day period because the test invoice was made by hand.)

### Customer portal (December 17, 2026)

- Panel: Tasha Greene's membership shows **Portal link**; it made a link valid until Dec 24, 6:28 p.m. with Copy.
- Link: opened Stripe's portal without sign-in, showing Silver Glow $49.00 due Jan 17, 2027 with Visa 4242, Update plan, Cancel plan, change card and History; the plan list showed all three plans (Silver Glow, Gold Radiance $89, Platinum Retreat $149).
- Switch: Silver Glow → Gold Radiance in the portal; the CRM membership changed to **Gold Radiance** (active, next charge Jan 17); switched back to Silver Glow and the CRM followed. No payment was recorded for either switch (prorations go on the next bill). The test left Stripe proration items on her Jan 17 bill (shown as $55.12, because the earlier hand-made test invoice moved her period end to Jan 14); remove the pending proration items in the Stripe Dashboard if wanted.
- A made-up link shows "This link is not valid or was replaced by a newer one…"; the return page shows "All set".
- Tests: 97 server tests and 9 panel tests pass.
- Not tested live: cancelling from the portal (covered by the existing `customer.subscription.updated` handling).

## 9. Not built yet (next phases)

- Tips and taxes (none are approved).
