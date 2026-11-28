# Employee attendance (clock-in / clock-out)

Employees clock in and out, take breaks and see their history in the CRM, signed in with their own account.
Admin and Manager review attendance, approve corrections and set the attendance policy. Physical verification
(rotating kiosk QR codes and the studio network) is described in [attendance-onsite.md](attendance-onsite.md); GPS is out of scope.

| Where | Who |
|---|---|
| **My Workspace** → My Attendance card (top of the page) | Staff (technicians) |
| **My Attendance** page | Admin, Manager, Receptionist (anyone with a linked employee record) |
| **Attendance** page | Admin, Manager |
| **Statistics → Staff Performance** → Attendance section | Admin, Manager (everyone); Staff (own numbers only) |

## 1. Audit (what existed)

- **Employees:** `staff` (active / inactive / onLeave, role).
  - The CRM user is linked through `staff.userId`, which Clerk sign-in resolves to.
  - The employee is always found on the server from the signed-in user.
- **Shifts:** `employeeShifts` is planned time.
  - Fields: start/end, `shiftDate`, `shiftType` regular / adHoc, `status` scheduled / completed / cancelled / onLeave.
  - Recurring schedules and leave come from the availability plugin, which turns them into shift rows.
  - **Attendance never changes shifts.**
- **Attendance before this:** none. The only measure was shift `status` = completed, set by hand, and My
  Workspace's "Attendance %" was calculated from it. That now uses clock records (§7).
- **Notifications:** the in-app channel already in use for review reminders and online bookings.
- **Scheduled jobs:** the workflow + custom-node pattern from review reminders.
- **Business time:** System settings `bwBusinessHours`: America/Chicago, 7:00 AM – 7:00 PM.
- **Audit:** created/updated-by on records; Phase 13's appointment change history was the model for the
  attendance audit trail.

## 2. Decisions

| Question | Decision |
|---|---|
| Grace periods / detection | Late after start + 5 min; early departure before end − 5 min. Missed clock-in flagged 15 min after the shift starts; missed clock-out 60 min after the shift ends (unscheduled sessions: 60 min after closing time). Editable. |
| Breaks | No paid/unpaid policy: breaks are just recorded. Worked time = clocked time − breaks. No payable-time figure. |
| Notifications | Exceptions only. Routine on-time clock-in/out notices can be turned on in the policy. |
| Shift status | Left alone. Shifts are planned time; attendance is actual time. |

## 3. Tables (`@parlour/plugin-crm`, created on start if missing; existing tables unchanged)

| Table | Purpose |
|---|---|
| `employeeAttendance` | One row per session. Holds `staffId`, `shiftId`, `workDate`, `clockInAt` / `clockOutAt`, a snapshot of the shift's `scheduledStartAt` / `scheduledEndAt`, and the gross / break / worked / late / early-arrival / early-departure / extra minutes. `status`: clocked_in / on_break / clocked_out / incomplete. Indicators are separate booleans: `isLate`, `isEarlyDeparture`, `hasExtraTime`, `isUnscheduled`, `missedClockOut`, `corrected`. Also `openKey` (UNIQUE: one open session per employee), `verification`, and `originalClockInAt` / `originalClockOutAt`. |
| `employeeAttendanceBreaks` | `attendanceId`, `startedAt` / `endedAt`, `durationMinutes`, `breakType` ("break"), `openKey` (UNIQUE: one open break per session), original times. |
| `attendanceCorrectionRequests` | Employee, attendance / break, type, proposed times, reason, `submittedAt`, status pending / approved / rejected, reviewer, `reviewedAt`, response. |
| `attendanceEvents` | Append-only audit trail: clock, break, correction, request, review, missed-attendance and settings events, with actor, reason and before/after values. |
| `attendanceShiftFlags` | `missed_clock_in` / `absent` per shift. UNIQUE `flagKey` means one flag, and one notification, per shift. |
| `attendanceSettings` | The policy (§2) plus optional page links. Its creation time marks when tracking started. |

`staffId` and `shiftId` are scalar keys, as in the availability plugin, because the staff and shift collections are
configured in the database and load after plugin collections.

## 4. Service and API

`attendance/service.ts` is the only code that changes attendance. It is exposed as the `attendance` resource:

| Action | Who | |
|---|---|---|
| `me`, `clockIn`, `clockOutCheck`, `clockOut` (`endBreak`), `startBreak`, `endBreak`, `history`, `requestCorrection`, `stats` | Own employee record (Admin, Manager, Receptionist, Staff) | `stats`: Staff see only their own |
| `list`, `summary`, `exportCsv`, `requests`, `review`, `correct`, `auditTrail`, `settings`, `updateSettings` | Admin, Manager | |

Rules:

- **Identity and time are the server's.** The employee is never taken from the request, and every timestamp is
  the server clock.
- **Concurrency.**
  - Every action runs in a transaction that locks the employee's staff row (the same lock the scheduling code
    uses).
  - The UNIQUE open keys back this up in the database.
  - Two simultaneous clock-ins give one session.
- **Idempotency.** Repeating clock-in, clock-out or a break action returns the current state with
  `already: true`; nothing is duplicated.
- **Clock-in.**
  - Links the session to the nearest shift that hasn't ended and starts within 120 min; otherwise the session is
    **unscheduled** and Admin/Manager are notified.
  - Lateness and early arrival are measured on the first session of a shift.
  - Clock-in is never restricted to the shift start.
- **Clock-out.**
  - Needs a confirmation dialog.
  - Warns about the employee's remaining appointments today; Admin/Manager are notified if there are any.
  - While on a break, the employee confirms "End break and clock out".
  - Nobody is ever clocked out automatically.
- **Breaks.** Only while clocked in; one open break at a time; any number per session.
- **Corrections.**
  - Employees request them; Admin/Manager approve or reject, with a reason required for rejection.
  - Admin/Manager can also correct directly (reason required) or add a missing record.
  - Original times are kept, every change goes in the audit trail, and metrics are recalculated.
  - Overlapping sessions or breaks are refused.
  - Nobody can review their own request, and two reviewers can't both decide.
- **Direct table access.** The six tables are list/get for Admin/Manager only through the collection API; create,
  update and delete are refused for everyone, so the rules can't be bypassed.
- **Rate limits** per user: 20 changes/minute, 240 reads/minute.

## 5. Calculations (`attendance/core.ts`, 20 unit tests)

| Measure | Rule |
|---|---|
| Gross | clock-out − clock-in |
| Breaks | Sum of breaks clipped to the session and merged (overlaps not double-counted) |
| Worked | gross − breaks |
| Late | clock-in − scheduled start, when beyond the grace period |
| Early departure | scheduled end − clock-out, when beyond the grace period. Cleared if the employee comes back for the same shift. |
| Extra time | Worked across all sessions of the shift − scheduled time (on the last session). Unscheduled: all of it. Not payroll overtime. |

All maths is on exact timestamps, rounded to minutes only when stored. Sessions crossing midnight and daylight-saving
changes are correct (tested on the 2026-11-01 Chicago change). The work date is the business date of the clock-in.

## 6. Scheduled check

The workflow **"Attendance: check missed clock-ins and clock-outs"** runs every 15 minutes, using the node
"Check missed attendance" (`attendance-scan`). It:

- flags a **missed clock-in** 15 min after a scheduled shift starts with no session, and notifies Admin/Manager
  (with the employee's appointments in that shift) and the employee;
- flags the shift as **absent** once it ends with no session;
- flags a **missed clock-out** on open sessions past the shift end (or past closing time when unscheduled)
  + 60 min. The session becomes `incomplete` but stays open, and the employee and managers are notified.

Each flag and notice happens once. Cancelled shifts, leave, inactive employees and shifts from before tracking
started are skipped. A later clock-in, or a correction, marks the flag resolved. Appointments, shifts and booking
availability are never changed.

## 7. Statistics

The Attendance section on Statistics → Staff Performance follows the page's date range and technician filter.
My Workspace's attendance figures use the same rules.

| Measure | Rule |
|---|---|
| Scheduled shifts | Started shifts, excluding cancelled and approved leave, counted from when tracking began |
| Attended / missed | Shifts with at least one session (counted once) / ended shifts with none |
| Hours | Scheduled vs. worked, plus breaks and extra time |
| Late arrivals / early departures | Counted once per shift |
| Attendance rate | attended ÷ (attended + missed) |
| Punctuality | attended shifts that weren't late ÷ attended shifts |

Appointment, revenue, skill-demand and review statistics are unchanged; Staff still see no financial figures.

## 8. Notifications (in-app)

| Event | Admin/Manager | Employee |
|---|---|---|
| Late arrival (with today's remaining appointments) | ✓ | |
| Unscheduled attendance | ✓ | |
| Early departure / clocked out with appointments left | ✓ | |
| Missed clock-in (with affected appointments) | ✓ | ✓ |
| Absent | ✓ | |
| Missed clock-out | ✓ | ✓ |
| Correction request | ✓ | |
| Correction approved / rejected | | ✓ |
| Routine clock-in/out | only if turned on | |

## 9. Physical verification

Implemented for kiosk QR codes and the studio network: see [attendance-onsite.md](attendance-onsite.md). It is the `onsite` check below.


`attendance/verification.ts` runs before every action. Today it checks: signed in → role allowed → linked employee →
active employee. The state check runs inside the transaction.

A QR, kiosk, studio-network or GPS check is added with `verifier.registerCheck(name, check)`. The check receives the
action, user, roles, employee and request (IP, headers, body), and returns evidence that is stored in
`employeeAttendance.verification`. Neither the service nor the tables need to change.

## 10. Files

| File | |
|---|---|
| `packages/plugins/@parlour/plugin-crm/src/server/attendance/core.ts` (+ `__tests__/core.test.ts`) | Calculations |
| `…/attendance/verification.ts` | Verification layer |
| `…/attendance/service.ts` | Attendance service |
| `…/attendance/resource.ts`, `rate-limit.ts` | API, table guard, rate limits, table creation |
| `…/attendance/instruction.ts` | Workflow node |
| `…/collections/employee-attendance*.ts`, `attendance-*.ts` | Six tables |
| `…/plugin.ts`, `…/staff-workspace.ts`, `package.json` | Wiring; My Workspace metrics from clock records |
| `scripts/ui/my-attendance.js` | My Attendance card + history (My Workspace and My Attendance page) |
| `scripts/ui/attendance-management.js` | Attendance page |
| `scripts/ui/staff-attendance-stats.js` | Statistics section (inserted between `BW-ATTENDANCE` markers) |
| `scripts/rbac/rbac-spec.js` | Receptionist menu: My Attendance |

Live setup (done):

- pages My Attendance and Attendance under Beauty Within Portal;
- the card on top of My Workspace;
- menus (Admin all; Manager both pages; Receptionist My Attendance);
- the workflow (enabled);
- the Statistics section.

## 11. Test results (2026-11-27, local)

Unit tests: `core.test.ts` 20/20.

Live tests run against the app, as staff_test (Grace Kim) and Admin:

| # | Test | Result |
|---|---|---|
| 1 | Clock in and out (API and the My Workspace card) | ✓ |
| 2–4 | Two simultaneous clock-ins | One session; the second and a third return `already` |
| 3 | Repeated clock-out | `already`, nothing changed |
| 5–6 | Start/end break, double start, double end | One open break at a time; repeats return `already` |
| — | Clock out while on a break without confirming | 409; with confirmation the break is closed and the employee clocked out |
| 7–11 | Correction approved for 9:20 AM – 4:40 PM on a 9–5 shift | worked 440 min, late 20, early departure 20, extra 0 |
| 7–11 | Then corrected to 5:10 PM | worked 470, early departure cleared |
| 12 | Clock-in after the shift ended | Flagged unscheduled |
| 16–17 | Page refresh, and a new browser origin | State and timer restored from the server |
| 18 | Staff → list / review / correct / settings, the attendance tables, direct create | 403 |
| 21–22 | Request → approve → audit trail | correction + request_approved recorded; re-approve returns `already` |
| 21–22 | Direct correction without a reason; an overlapping missing record | 400 (no reason); 409 (overlap) |
| — | Invalid requests | Out before in: 400; future time: 400 |
| 20 | Admin | Summary cards, list, CSV export, statistics |
| 29 | Card at 320 / 375 / 768 px | No horizontal overflow; 52 px buttons |
| — | Statistics → Staff Performance | Attendance section renders with per-technician rows |

Not run end to end here, but covered by unit tests or by design:

- overnight sessions and daylight saving (unit tests);
- multiple shifts a day (unit test of shift matching);
- Receptionist self-service (the test receptionist account has no linked employee: its `me` is refused with "not
  linked", and management actions return 403).

Scheduled check (13, 24): an unscheduled session opened at 7:45 PM was flagged at the 8:00 PM run (closing time 7 PM + 60 min). The session became `incomplete`, one `missed_clock_out` audit event was written, and a single "Missed clock-out" notice went to Admin/Manager and the employee. Clocking out afterwards closed it and kept the indicator. The test sessions remain in the table as Grace Kim's
(unscheduled, short) and are marked by their times on 2026-11-27.

## 12. Known limitations

- The correction forms use the device's time zone for entered times.
- The workflow editor shows the "Check missed attendance" node without a custom editor card: the legacy client of
  the CRM plugin is a placeholder. The node needs no settings.
- Rate limits are in memory, per server process.
- No payroll, payable time or paid/unpaid breaks (no approved policy).
