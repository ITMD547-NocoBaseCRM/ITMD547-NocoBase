# Staff appointment read-only access and employee service assignment (2026-11-21)

## Audit

- **Employees and staff** are the same records: the `staff` collection. The Staff page lists them, and Settings →
  Staff Access → Employee accounts manages their CRM accounts. There is no separate Employees collection.
- **Employee ↔ Services** already existed as a many-to-many: `staff.services` through `staffServices`
  (21 assignments), with `services.staff` as the reverse. It is reused; nothing was recreated or duplicated.
- **Forms:**
  - *Add Staff* (Staff page → Add Staff) had no services field.
  - The Staff Edit form and details already showed services.
  - *Add Employee* (Staff Access → "Add employee & invite") had none and said "add them later".
- **Appointments:** the appointment form already offered only technicians who are free and perform the selected
  services, and the server already refused a booking with a technician who doesn't perform them. The shared
  "available staff" lookup did not filter by service, so the Dashboard's "Assign staff" could offer unqualified
  technicians.
- **Staff role:** Staff could create appointments (for themselves) and change status and notes on their own.
- **Custom controls:** three page controls change appointments without checking permissions (the status dropdown in
  the Appointments table, and the status and staff dropdowns in the Details drawer).

## Changes

### Staff: appointments are read-only (server)

- `scripts/rbac/rbac-spec.js`: Staff `appointments` = view only, scoped to their own appointments (they can still
  filter, search and use the calendar). No create, update (status, reschedule, cancel, reassign, notes) or delete. The
  `appointmentServices` view was already read-only, prices were already hidden, and Admin, Manager and Receptionist are
  unchanged.
- Page controls (`scripts/staff-readonly/appointment-controls.js`, patched into the 12 deployed copies):
  - the three custom dropdowns check `appointments:update` and show the plain value for roles that may not update;
  - NocoBase's own buttons (Add, Edit, Delete, Import) already hide themselves when the role lacks the permission.
  - Note: the repo copy of `scripts/ui/appointment-details-staff.js` doesn't parse (curly quotes used as string
    quotes) and differs from what is deployed. It was left as is; the patch works on the deployed code.

### Services (same relationship everywhere)

- **Add Staff and Edit Staff forms (Staff page):**
  - a "Services" field (`staff.services`): searchable multi-select with removable tags, loaded from the
    Services collection and limited to active services;
  - the Staff table has a Services column, and the details view already showed services.
- **Add Employee (Staff Access → "Add employee & invite"):**
  - a "Services" searchable multi-select (active services, names only);
  - `employeeOnboarding:createAndInvite` validates the ids (existing, active) before creating anything and saves
    them through the same `staff.services` relationship;
  - the Employee accounts table has a "Services" column.
- **Specialty removed from the forms:** Add Staff, Edit Staff and Add Employee no longer show a Specialty field,
  and the Staff search no longer searches it. The `staff.specialty` column and existing values are kept (not deleted).
- **Server rule:** a new assignment of an **inactive** service is refused (`staffServices` before create, any path:
  forms, API, association). Existing assignments are kept.

### Appointments ↔ services

- The `appointmentAvailability:availableStaff` lookup now returns only technicians who perform every selected service.
  It uses the services passed in, or the services already on the appointment being changed, so the Dashboard's
  "Assign staff" now offers only qualified technicians. The appointment form already filtered this way.
- The server keeps refusing a booking with a technician who doesn't perform the service. Shift, leave, overlap and
  Sunday-only checks are unchanged.
- Existing appointments are never changed when assignments change. The check only runs when a booking is created or
  rescheduled.

### Permissions

| | Appointments | Service assignments |
|---|---|---|
| Admin | full | full |
| Manager | manage | manage (create, edit, remove) |
| Receptionist | manage (no delete) | view only |
| Staff | own, view only | own, view only |
| Member | – | – |

## Tests (2026-11-21)

- RBAC live suite: **205/205**. New checks:
  - Staff cannot create appointments, or change status, cancel, reschedule, reassign, edit notes, delete or add
    services on their own appointments.
  - Staff see only their own assignments and cannot add, remove or set them (directly or through the association).
  - Receptionist views assignments but cannot change them.
  - Staff still see only their own appointments and no financial data.
- Static RBAC tests 10/10 (Staff appointments view-only; Staff and Receptionist assignments view-only; Manager
  manages).
- Live checks:
  - A Manager created an employee with 4 services (Brazilian take it all off, Under Arm, Full Leg Wax, Eyebrow
    Shaping Wax); they persisted, loaded for editing, and an edit to 2 was saved.
  - An inactive service was refused through the form, the API and Add Employee; Add Employee stopped before
    creating anyone.
  - Receptionist edit refused (403).
  - Available technicians for Under Arm (nobody assigned) returned none.
  - Booking a technician for a service they don't perform was refused.
  - The probe employee was removed afterwards.
- UI:
  - The Add Staff form shows "Services" with search and tags; inactive services aren't offered.
  - As Staff, the Appointments calendar and list show no Add or Import buttons.

## Files

- `scripts/rbac/rbac-spec.js`, `rbac.test.js`, `verify-rbac.js`; `docs/rbac-test-results.json`
- `scripts/staff-readonly/appointment-controls.js`
- `packages/plugins/@salon/plugin-auth-clerk/src/server/employee-accounts.ts`,
  `src/client-v2/shared/EmployeeAccountsPanel.tsx`
- `packages/plugins/@parlour/plugin-appointment-availability/src/server/plugin.ts`, `availability-service.ts`
- Live page configuration: the Staff page's Create and Edit forms and table, and the appointment JS controls

No database migration was needed. The relationship already existed, and no data was changed except the probe
records, which were removed.
