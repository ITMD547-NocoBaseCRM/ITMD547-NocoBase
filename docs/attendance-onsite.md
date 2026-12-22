# On-site attendance verification (kiosk QR code + studio network)

Clock-in and clock-out (and, if configured, breaks) can require proof that the employee is at the studio. There
are three layers:

1. **Identity.** The employee is signed in with their own account (Clerk), as before.
2. **Rotating QR code.** A registered studio kiosk shows a code that changes every ~20 seconds. The employee scans
   it from My Attendance.
3. **Studio network.** The request must come from an approved public IP address of the studio's internet
   connection.

Both checks are **off** until an Admin turns them on. Turning one on is refused until it can work:
- QR needs an active kiosk.
- The network check needs an approved network.

So nobody is locked out by accident.

| Where | Who |
|---|---|
| **Settings → Attendance Settings** (`/admin/settings/attendance-settings`, snippet `pm.attendance-settings`) | Admin: full control. Manager: view only. Receptionist / Staff: not shown. |
| **`/attendance-kiosk`** (public URL, no sign-in) | The studio tablet |
| **My Attendance** card / page | Employees: the scanner opens when an action needs it |

## 1. Audit (what existed)

- **Verification layer.** `attendance/verification.ts` (`AttendanceVerifier`) already ran before every attendance
  action, with `registerCheck(name, check)` as the extension point. The evidence it returns is stored in
  `employeeAttendance.verification`.
- **Attendance writes.** `AttendanceService` (`clockIn`, `clockOut`, `startBreak`, `endBreak`):
  - Each runs in a transaction that locks the employee's staff row.
  - This is where the QR redemption is now written, so it is atomic with the attendance change.
- **Client IP.** No proxy is configured in the repo:
  - `docker-compose.ec2.yml` publishes port 13000 directly.
  - `docs/ec2-deployment.md` recommends Nginx or an AWS load balancer for HTTPS.
  - Koa's `proxy` setting is off, so `ctx.request.ip` is the TCP peer.
- **Libraries.**
  - antd 5 has a `QRCode` component (used on the kiosk).
  - `jsqr` 1.4 is already in `node_modules` and is used by the scanner, together with the browser's
    `BarcodeDetector` where available.
- **Client.** The app runs the legacy (v1) client for `/admin` and public routes. The CRM plugin's legacy client
  was an empty placeholder; it now registers the kiosk route and the scanner.

## 2. Design decisions

- **Separate settings table.** On-site settings live in `attendanceSecuritySettings`, not in the attendance
  policy row. That row is editable by Managers; security settings are Admin-only.
- **Kiosk identity.** The kiosk is **not a NocoBase user or role**.
  - It is enrolled once with a one-time code. It then holds a random 32-byte credential in an `HttpOnly`,
    `SameSite=Strict` cookie scoped to `/api`, `Secure` on HTTPS.
  - Page scripts can't read the cookie. The server stores only its SHA-256 hash.
  - The credential works only on the four `attendanceKiosk` actions.
  - No Admin session is needed on the tablet. A staff member signed in on the same browser changes nothing,
    because the kiosk page sends no user token.
- **QR tokens.**
  - 32 random bytes (base64url). The QR text is `BWATT1:<token>`.
  - Only the SHA-256 hash is stored.
  - Each code is accepted for `qrTtlSeconds` (default 30 s). The kiosk shows a new one 10 s before that, so a code
    scanned just before the swap still works.
- **Redemption.**
  - One row per employee per code. `redemptionKey = "<tokenId>:<staffId>"` is UNIQUE.
  - It is written inside the same transaction as the attendance change. A failed action never consumes the code.
  - The same employee can't use a code twice, even in a race. Several employees can scan the same code.
- **Network.**
  - IPv4, IPv6, IPv4-mapped IPv6 and CIDR ranges are supported.
  - Ranges wider than /16 (IPv4) or /32 (IPv6) are refused as almost certainly a mistake.
  - A new IP is **never** trusted automatically. An Admin adds it, either by typing it or with "Approve my
    current network" (with a confirmation step).
  - Every change is logged and announced.
- **Kiosk network.** When the network check is on, the kiosk itself must also be on an approved network to show
  codes. A stolen kiosk credential is useless off-site.
- **Not implemented, by design:** GPS, biometrics, device fingerprinting, payroll.

## 3. Tables (`@parlour/plugin-crm`, created on start if missing)

All of them are closed to the collection API for every role, Admin included. They are used only through the
`attendanceSecurity` / `attendanceKiosk` resources.

| Table | Holds |
|---|---|
| `attendanceSecuritySettings` | `qrEnabled`, `networkEnabled`, `qrTtlSeconds` (15–120, 30), `requireClockIn`/`ClockOut` (on), `requireBreakStart`/`BreakEnd` (off), `logRetentionDays` (90), `failureAlertThreshold` (3) |
| `attendanceLocations` | name, address, time zone, active, `approvedIps` [{ value, label, addedAt, addedBy, detected }] |
| `attendanceKiosks` | name, location, status (pending / active / disabled / revoked), `credentialHash`, `enrollmentCodeHash` + expiry, registered / last seen (masked IP) / revoked |
| `attendanceQrTokens` | kiosk, location, `tokenHash` (unique), issued / expires / revoked |
| `attendanceQrRedemptions` | `redemptionKey` (unique), token, employee, attendance record, action |
| `attendanceVerificationLogs` | category (attempt / kiosk / network / settings), action, outcome, reason, employee, kiosk, location, **masked** IP, network approved, details. Never raw tokens, codes or credentials. |
| `attendanceSecurityAlerts` | `alertKey` (unique): deduplicates notices |

## 4. API

- **`attendance:*` (unchanged actions).**
  - `clockIn`, `clockOut`, `startBreak` and `endBreak` accept `qr` (the scanned text).
  - `me` now returns `verification`: which checks each action needs.
  - `clockOutCheck` (the appointment warning before clock-out) is a read and needs no code.
- **`attendanceSecurity:*`** (signed in; role checked in the service).
  - Admin and Manager: `overview`, `logs`.
  - Admin only: `updateSettings`, `saveLocation`, `addNetwork` (`value` or `useCurrent`), `removeNetwork`,
    `createEnrollment` (new kiosk or re-enroll; returns the code once), `setKioskStatus`
    (active / disabled / revoked).
- **`attendanceKiosk:*`** (public; kiosk cookie).
  - `status`, `token`, `enroll` (10 attempts per 15 min per IP), `forget`.
  - `Cache-Control: no-store`.
- **Errors** carry a `code` next to the message:
  - `qr_missing`, `qr_invalid`, `qr_expired`, `qr_used`, `kiosk_unavailable`, `network`, `network_unconfigured`.
  - My Attendance uses the code to offer "Scan again" / "Try again" / "Request a correction".

## 5. Trusted client IP and proxies (production)

The server decides the client IP itself (`attendance/network.ts`, `resolveClientIp`):

- **Without `ATTENDANCE_TRUSTED_PROXIES`:** the TCP peer address is used, and `X-Forwarded-For` / `X-Real-IP`
  are ignored completely. Spoofing them has no effect; this was tested.
- **With `ATTENDANCE_TRUSTED_PROXIES`:**
  - The variable is a comma-separated list of IPs / CIDRs of *your* proxies.
  - Forwarding headers are read only when the TCP peer is one of them.
  - `X-Forwarded-For` is walked from right to left, skipping trusted proxies. The first untrusted address is the
    client, so entries a client puts on the left are never reached.

| Deployment | Setting |
|---|---|
| Docker on EC2, port 13000 published directly (current compose file) | Leave unset. Not recommended for production: no HTTPS, so phone cameras won't work. |
| Nginx on the same host, NocoBase on 127.0.0.1:13000 | `ATTENDANCE_TRUSTED_PROXIES=127.0.0.1,::1` |
| Nginx on the host, NocoBase in Docker (bridge network) | the Docker bridge gateway, e.g. `ATTENDANCE_TRUSTED_PROXIES=172.17.0.1` (check `docker network inspect bridge`) |
| AWS Application Load Balancer | the VPC subnets of the ALB, e.g. `ATTENDANCE_TRUSTED_PROXIES=10.0.0.0/16`, and **only** allow port 13000 from the ALB security group |

Nginx must **replace** (not append to) whatever the client sent:

```nginx
location / {
  proxy_pass http://127.0.0.1:13000;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $remote_addr;   # not $proxy_add_x_forwarded_for
  proxy_set_header X-Forwarded-Proto $scheme;
}
```

Other production notes:

- **HTTPS is required.** Phone browsers only allow the camera on HTTPS, and the kiosk cookie gets `Secure`
  (from `X-Forwarded-Proto: https` sent by a trusted proxy, or `ATTENDANCE_KIOSK_COOKIE_SECURE=true`).
- **Check the server's view.** After deploying, open Attendance Settings from the studio Wi-Fi. "Your IP as the
  server sees it" must be the studio's public IP. A private address (10.x, 172.16–31.x, 192.168.x, 127.x) means
  the proxy setting is wrong, and the page warns about it.
- **Approve the network.** From the studio Wi-Fi, use "Approve my current network". If the ISP rotates the
  address, approve the provider's range, or ask for a static IP.
- **Set up the kiosk.**
  1. Attendance Settings → Kiosks → Add kiosk. This gives a 10-character code, valid for 15 minutes, single use.
  2. On the tablet, open `https://<host>/attendance-kiosk` and enter the code.
  3. Keep the page full-screen. It requests a screen wake lock where the browser supports it.
- **Turn it on.** Switch on "Rotating QR code" and/or "Studio network", then Save.
- **Rate limits** are per server process and in memory. A multi-instance deployment needs a shared store.

## 6. Notifications (in-app, to Admin and Manager, deduplicated)

| Event | Dedup |
|---|---|
| Repeated failed verification (≥ threshold in 10 min) | once per employee per hour |
| QR code reused by the same employee (possible shared photo) | once per code and employee |
| Kiosk revoked / disabled | per change |
| Kiosk offline (no request for 15 min during business hours while QR is on) | once per outage, from the 15-minute attendance check |
| Kiosk not on an approved network | once per kiosk per hour |
| Approved network added / removed, verification switched on / off | per change |

The 15-minute attendance check also does housekeeping. It deletes:
- codes that expired more than a day ago;
- redemptions, logs and alerts older than the retention period.

## 7. Security limitations (documented, not solved)

- **Shared public IPs.** A coworking building, a mall or a carrier-grade NAT can give the studio's IP to
  neighbours. The network check then proves "same building network", not "inside the studio". The QR code covers
  the gap.
- **VPN / remote desktop.** An employee at home who connects through a VPN that exits at the studio, or who
  remote-controls a studio computer, passes the network check. The QR still has to be scanned from the kiosk
  screen.
- **Photographed codes.** A code photographed and sent to someone off-site works for ≤ 30 s, and only from an
  approved network if that check is on. Reuse by the same person raises an alert. Keep both checks on together.
- **Kiosk compromise.** Someone with the tablet can show codes, but only from an approved network (when that
  check is on). Revoke the kiosk from Attendance Settings; that also stops the codes on its screen at once.
- **Account sharing.** Nothing here proves *who* holds the phone. A colleague signed in as someone else can clock
  them in. That is a policy matter; biometrics are out of scope by design.
- **Loopback in development.** Locally the server sees 127.0.0.1. Approving it only makes sense on a dev
  machine.

## 8. Files

- **Server:**
  - `src/server/attendance/network.ts`: tokens, IP parsing / CIDR, trusted client IP.
  - `onsite-core.ts`: settings, requirements, timing, cookie.
  - `onsite.ts`: check, redemption, kiosk, admin API, alerts, maintenance.
  - `service.ts`, `resource.ts`: integration.
  - `collections/attendance-{security-settings,locations,kiosks,qr-tokens,qr-redemptions,verification-logs,security-alerts}.ts`.
- **Client (legacy):**
  - `src/client/plugin.tsx`
  - `src/client/attendance/KioskPage.tsx`, `KioskRouteV1.tsx`
  - `scanner.tsx` (camera + jsQR / BarcodeDetector)
- **Settings page:** `src/client-v2/shared/AttendanceSettingsPage.tsx` (shared), registered in `src/client/plugin.tsx` (`attendance/AttendanceSettingsV1.tsx`) and `src/client-v2/plugin.tsx` (`pages/AttendanceSettingsV2.tsx`). It was first a JS block on a portal menu page (`scripts/ui/attendance-settings.js`, kept for reference); that menu page was removed on 2026-12-10 once the Settings page was verified (backup: `scripts/backups/attendance-settings-menu-page.backup.json`).
- **UI block:**
  `scripts/ui/my-attendance.js` (v2: scanner, specific errors, correction fallback).
- **Tests:** `__tests__/network.test.ts` (9), `onsite-core.test.ts` (12), `onsite.test.ts` (7).

## 9. Test results (2026-11-27, local; executed, not assumed)

**Unit tests:** 48 passing across `core`, `network`, `onsite-core` and `onsite`.

**Live tests**, run against the dev server through the API as Grace Kim (staff_test), Admin, and Admin acting as
Manager / Receptionist:

| # | Test | Result |
|---|---|---|
| 1 | Turn on QR with no kiosk / network with no approved IP / TTL 5 s | refused (`no_kiosk`, `no_network`, `invalid`) |
| 2 | Add 0.0.0.0/0, "hello" | refused |
| 3 | `X-Forwarded-For` / `X-Real-IP` spoofed to 203.0.113.9 | server still sees 127.0.0.1 |
| 4 | Approve current network twice | second refused (`exists`) |
| 5 | Kiosk token before enrollment | 403 `kiosk_unregistered` |
| 6 | Enroll with wrong code; right code (lowercase); same code again | 422; 200 with HttpOnly cookie (invisible to `document.cookie`); 422 |
| 7 | Kiosk page `/attendance-kiosk` | branding, location, clock, QR, countdown, status pills |
| 8 | Clock in with no code / a URL / a fake well-formed token | `qr_missing`, `qr_invalid`, `qr_invalid` |
| 9 | 3 failures in 10 min | one "repeated verification failures" alert; later failures in the hour not re-sent |
| 10 | Valid code → clock in | clocked in; redemption + success log |
| 11 | Same code → clock out | `qr_used`; "QR code reused" alert |
| 12 | Break start / end (not required) | no code needed |
| 13 | Two simultaneous clock-outs with one new code | one clocked out, the other `already` (no double write) |
| 14 | Code used after 31 s | `qr_expired` |
| 15 | Studio network removed → kiosk asks for code | 403 `network`; "kiosk off the studio network" alert |
| 16 | Network only, client not approved; plus spoofed `X-Forwarded-For` of an approved range | `network` both times |
| 17 | Network re-approved → clock in / out without QR | OK |
| 18 | Revoke kiosk → staff uses a code from before; kiosk asks for a code | `kiosk_unavailable`; 403 |
| 19 | Enable a revoked kiosk | refused: must re-enroll |
| 20 | Re-enroll → enroll → code | works |
| 21 | Disable kiosk → staff uses its code; enable | `kiosk_unavailable`; active again |
| 22 | Staff: overview / updateSettings / createEnrollment | 403 |
| 23 | Staff and Admin: `attendanceKiosks:list`, `attendanceQrTokens:list`, `attendanceKiosks:update` | 403 |
| 24 | Manager: overview / logs; updateSettings / addNetwork / revoke | 200 (view only, `canEdit false`); 403 |
| 25 | Receptionist: overview; anonymous: overview | 403; 401 |
| 26 | Verification log (all entries) | 33 entries; attempt IPs masked; no `BWATT1` text and no token-length strings anywhere |
| 27 | My Workspace as staff: hint text; Clock in → scanner (camera simulated with a QR image stream) | rear camera requested, code decoded with jsQR, camera stopped, server's `qr_invalid` shown with "Scan again" / "Request a correction" |
| 28 | Camera permission denied (simulated) | "Camera access was blocked…" with Try again / Cancel; Cancel sends nothing |
| 29 | Attendance Settings page (Admin) | status, warnings (127.0.0.1), settings, locations, kiosks, log |

**Not tested live:**
- A real phone camera scanning the real kiosk screen. The camera was simulated: the test machine has no camera.
- A second linked employee sharing one code. This is covered by the unit test.
- The offline-kiosk notice, which needs 15 minutes of kiosk silence during business hours.

**State after testing:**
- Both checks are switched **off** again.
- Location "Beauty Within Studio" exists with 127.0.0.1 approved.
- Kiosk "Front desk tablet" is active and enrolled in the test Chrome profile at `http://localhost:13000`.
