/**
 * Attendance verification layer. Runs before every attendance action and is kept separate from persistence and
 * calculations (service.ts): a check only answers "may this action happen now?" and adds evidence to the record.
 *
 * Today's checks (in order): authenticated user → linked employee record → active employee → role allowed →
 * valid session state (the state check runs in the service, inside the transaction).
 *
 * Future physical verification plugs in here as further checks, registered with `registerCheck`, without changing
 * the service or the tables (the evidence lands in `employeeAttendance.verification`):
 * - Rotating QR code: the client sends the scanned code; a check validates it (short-lived, signed) and adds
 *   `{ method: 'qr', codeId }`.
 * - Registered studio kiosk: a kiosk device token header, checked against a kiosk registry.
 * - Approved studio network: the request IP checked against approved networks.
 * - GPS geofencing: client coordinates checked against the studio location and radius.
 */

export class AttendanceError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
    this.name = 'AttendanceError';
  }
}

export type AttendanceAction = 'clock_in' | 'clock_out' | 'break_start' | 'break_end' | 'view' | 'request_correction';

export type VerificationContext = {
  action: AttendanceAction;
  user: { id: number | string; label: string } | null;
  roles: string[];
  staff: { id: any; firstName?: string; lastName?: string; active?: any; userId?: any } | null;
  request: { ip?: string; headers?: Record<string, any>; body?: any };
};

export type VerificationCheck = (c: VerificationContext) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void;

/** Roles that clock in and out for themselves (when linked to an employee record). Member has no attendance. */
export const ATTENDANCE_ROLES = ['admin', 'manager', 'receptionist', 'staff'];

const authenticated: VerificationCheck = (c) => {
  if (!c.user) throw new AttendanceError('unauthenticated', 'Please sign in.', 401);
};
const roleAllowed: VerificationCheck = (c) => {
  if (!c.roles.some((r) => r === 'root' || ATTENDANCE_ROLES.includes(r))) throw new AttendanceError('forbidden', 'Your role has no attendance access.', 403);
};
const linkedEmployee: VerificationCheck = (c) => {
  if (!c.staff) throw new AttendanceError('no_employee', 'Your account is not linked to an employee record. Ask an Admin to link it in Staff Access.', 403);
};
const activeEmployee: VerificationCheck = (c) => {
  if (c.action === 'view') return;
  if (!['active', true].includes(c.staff?.active)) throw new AttendanceError('inactive', 'Your employee record is not active, so attendance actions are not available.', 403);
};

export class AttendanceVerifier {
  private readonly checks: Array<{ name: string; check: VerificationCheck }> = [
    { name: 'authenticated', check: authenticated },
    { name: 'role', check: roleAllowed },
    { name: 'employee', check: linkedEmployee },
    { name: 'active', check: activeEmployee },
  ];

  /** Add a check (e.g. QR, kiosk, network, GPS). Checks run in registration order. */
  registerCheck(name: string, check: VerificationCheck) {
    this.checks.push({ name, check });
  }

  /** Throws AttendanceError on the first failing check; returns the evidence to store with the record. */
  async verify(c: VerificationContext) {
    const evidence: Record<string, unknown> = { method: 'authenticated_session', checks: [] as string[] };
    for (const { name, check } of this.checks) {
      const extra = await check(c);
      (evidence.checks as string[]).push(name);
      if (extra) Object.assign(evidence, extra);
    }
    return evidence;
  }
}
