# Services catalog – actual BeautyWithin services (2026-11-20)

The Services collection now holds the real BeautyWithin catalog (86 services in 10 categories) instead of the demo
services. The collection was not rebuilt and no appointment, payment, customer, employee, membership or review was
deleted or changed.

## 1. Schema audit

| Need | Before | Now |
|---|---|---|
| Name, description, duration (min), active | `name`, `description`, `durationMinutes`, `active` | reused |
| Category | one category (`serviceCategory`, belongs-to) | reused as the **main** category |
| Several categories | – | `listedInCategories` (many-to-many through `serviceCategoryListings`) for services listed in several sections (Men's Services, Promotions) |
| Price | `price` (double, whole dollars) | reused; kept as is (all catalog prices are whole dollars, stored exactly). Empty = not specified, never $0 |
| Service type | – | `serviceType`: service / membership / package / promotion |
| Promotional availability | – | `availableDays` (e.g. Sunday only), optional `availableFrom` / `availableUntil` (left empty: no dates were supplied) |
| Membership eligibility | `membershipBenefits` (membership ↔ service, discount %, included quantity, period) | reused |
| Package price and sessions | – | `packagePrice` (decimal 10,2), `packageSessions` |
| Stable import key | – | `sourceKey` (unique; catalog key, so re-imports never duplicate) |
| Booking price history | `appointmentServices.priceAtBooking` / `durationAtBooking` (filled from the service when the line is created) | unchanged: past bookings keep their price and duration |
| Revenue statistics | from `payments` (Earnings, Staff Performance) and booked prices (Dashboard) | unchanged |
| Staff ↔ services | `staffServices` (checked by the scheduler) | unchanged; new services are assigned in the UI |
| Wix sync | none in the project | – |

## 2. Import

`scripts/services-catalog/`:

- `catalog.js`: the supplied catalog. There are 92 listings, which make 86 distinct services. The 6 repeats (Ears Wax,
  Nose wax, Men's Eyebrow Wax, Back Facial Treatment and Swedish Massage under Men's Services, and the Sunday facial
  under Promotions) are the same record, listed in the extra category. Descriptions are copied verbatim where the
  source has one (19) and are never invented.
- `plan.js`: matching and planning, with no I/O. A service matches by `sourceKey`, then by an explicit mapping, then by
  an exact name (ignoring case and spacing). Similar names are never merged. A name that several records share blocks
  that service until it is mapped.
- `dry-run-core.js`: read-only snapshot (the backup), usage counts and a revenue baseline in integer cents.
- `apply-core.js`: adds the fields, creates categories and services, updates matches, adds the extra listings, links
  the membership service, deactivates obsolete services, then verifies the result.
- `rollback-core.js`: undoes the import from the backup.
- `cli.js`: `yarn services:catalog dry-run | apply [--check] | rollback <backup.json> [--check]`.

### Decisions (owner, 2026-11-20)

- The demo services that bookings still use are **deactivated, not deleted**: Haircut & Style, Full Color, Balayage,
  Classic Manicure, Spa Pedicure and Classic Facial. Together with Swedish Massage and Deep Tissue they appear on 396
  booked lines (348 seed appointments) and the payments behind the statistics. Deleting them would break that
  history. They can be removed together with the demo data later.
- The existing "Deep Tissue" ($110, 75 min) **is** the catalog's "Deep Tissue Massage": updated in place ($140,
  60 min). Its 66 past bookings keep $110 and 75 min.
- "Swedish Massage" was updated in place ($90 → $120). Its 94 past bookings keep $90.
- "Membership Brazilian take it all off" has no standalone price. It is linked to **Silver Glow** as a 100% covered
  benefit; the included quantity and period are left for an Admin to set.
- "Package of Body Sculpting Cavitation" has 4 sessions of 1 hour for $400.
- Similar names are separate services, as on the booking site: Eyelash Tint / Lash Tint, Deep Clean Pore Renewal /
  Deep pore cleansing facial, Back Glow Ritual / Back Facial Treatment, Full back wax / Full back wax & Shoulders,
  HydraLift / Thanksgiving Hydra Facial, and the classic / hybrid lash fills.
- New services are assigned to technicians **in the UI** (Staff → employee → Services). The scheduler only books a
  service with a technician assigned to it.

### Result

| | Count |
|---|---|
| Categories created | 10 (Body Waxing, Facial Treatments, Eyebrows & Face, Eyelashes, Massage & Body Care, Makeup, Men's Services, Membership Services, Packages, Promotions) |
| Services created | 84 |
| Services updated (matched) | 2 (Swedish Massage, Deep Tissue → Deep Tissue Massage); existing descriptions kept |
| Demo services deactivated | 6 (history kept) |
| Old categories deactivated | Hair, Nails and Massage (no active services left; Skincare was already inactive) |
| Extra category listings | 8 services |
| Membership link | 1 (Silver Glow) |

Packages (`serviceType` = package, `price` empty, `packagePrice` / `packageSessions`):

| Package | Package price | Sessions | Session length |
|---|---|---|---|
| Brightening package of 4 | $400 | 4 | 60 min |
| Package of Body Sculpting Cavitation | $400 | 4 | 60 min |
| Black Friday 3 Lash Lifts 🖤 | $299 | 3 | 60 min |
| Black Friday 6 Brazilian Waxs 🖤 | $360 | 6 | 30 min |

A booked package session gets no price from the catalog (the package total is never charged per session); payments
record what was actually paid. Booking a package reserves one session, never all of them.

**Not specified:** "Sculping massage" has no price (empty, not $0). Set it before taking bookings.

## 3. Scheduling

- Durations are in minutes (`durationMinutes`). The appointment form sets the end time from the selected service's
  duration as before, and booked lines keep their own duration.
- **Sunday-only:** "Signature Facial Sundays- SUNDAYS ONLY" has `availableDays` = Sunday. The appointment
  availability plugin now refuses a booking with a service on a day outside its `availableDays`, or outside
  `availableFrom` / `availableUntil` when those are set. It checks the salon's calendar date, also for unassigned
  appointments (`serviceBookingBlock`, unit-tested).
- Existing rules are unchanged: technician availability, shifts, leave, overlaps, and which technicians perform which
  service.
- No existing appointment date, time or duration was changed.

## 4. Services page (Admin, Manager)

Services → Service List:

- **Columns:** Category, Name, Duration, Price, Active, Description, Type, Bookable days, Package price, Sessions in
  package, Also listed in.
- **Toolbar filters:** category (main category or "also listed in"), type, and active status. CSV export includes the
  new columns.
- **Forms:** the Add, Edit and View popups now include category, type, bookable days, promotion dates, package price and
  sessions, and "also listed in".
- **Permissions:** Admin and Manager can create and edit services. Receptionist and Staff can view. Staff see only the
  services they perform; per the owner's earlier decision they see list prices, never booked prices, payments or
  revenue (financial guard, docs/rbac.md §17).

## 5. Verification (2026-11-20)

| Check | Result |
|---|---|
| All 92 listings accounted for: 86 records, the 6 repeats point to the same record | ✓ |
| Every service: name, duration, price, category, type, bookable days, package price and sessions, extra listings, description and membership link match the catalog | ✓ (0 differences) |
| Missing prices stay empty (Sculping massage, membership, packages) | ✓ |
| No duplicate names | ✓ |
| Booked lines 396, $34,725.00 booked, 24,855 booked minutes: unchanged | ✓ |
| Payments 380, $25,594.00 paid, $100.00 refunds: unchanged | ✓ |
| 348 appointments, start and end times: unchanged | ✓ |
| Re-running the import: 0 creates, 0 updates | ✓ |
| Filters (category including extra listings, type, active) | ✓ |
| Unit tests: `yarn test:services-catalog` (7), Sunday-only and date window (2, availability tests) | ✓ |
| Sunday facial refused on a Saturday (also unassigned), accepted on a Sunday | ✓ |
| New service booked after a Manager assigned the technician: price $60 and 30 min copied to the booking | ✓ |
| Technician not assigned to the service: booking refused | ✓ |
| Package session booked: no price on the line (package total not charged per session) | ✓ |
| Manager creates, edits and deletes services; Receptionist and Staff cannot edit (403) | ✓ |
| Staff: own services with list prices; booked prices hidden; revenue aggregate refused (403) | ✓ |
| RBAC live suite (incl. financial restrictions, reviews, Staff Performance) | 188/188 |

Test bookings and technician links created for these checks were removed afterwards.

## 6. Rollback

1. `yarn services:catalog rollback scripts/backups/services-backup-before-catalog.json --check` (preview), then again
   without `--check`. The rollback:
   - restores the original 8 services and the old categories' active flags;
   - deletes imported services and categories nobody uses, and deactivates any that were booked since;
   - removes the Silver Glow benefit.
2. The added fields stay (unused). Remove them in Settings → Data sources → services if required.
3. Sunday-only check: revert `packages/plugins/@parlour/plugin-appointment-availability/src/server/{availability-service,plugin}.ts`.
   It does nothing when services have no `availableDays` or dates.

## 7. Files

- `scripts/services-catalog/` (catalog, plan, plan tests, dry-run, apply, rollback, CLI)
- `scripts/backups/services-backup-before-catalog.json`, `scripts/backups/services-dry-run-before-catalog.json`
- `packages/plugins/@parlour/plugin-appointment-availability/src/server/availability-service.ts`, `plugin.ts` and
  `availability-service.test.ts` (Sunday-only and date-window bookings)
- Services page (live configuration): table columns, toolbar filters, Add/Edit/View forms
- Role permissions re-applied so the new fields are readable and editable (`scripts/rbac`, unchanged rules)
- `package.json`: `services:catalog`, `test:services-catalog`
