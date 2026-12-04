import type { Application } from '@nocobase/server';
import { FixedWindowLimiter } from './rate-limit';
import { AttendanceService } from './service';
import { AttendanceError } from './verification';

/**
 * The `attendance` resource: the only way to change attendance. Signed-in users only; each action checks the
 * caller's own employee record (self-service) or the Admin / Manager role (management) inside the service.
 * The attendance tables themselves are read-only through the collection API (Admin / Manager) and closed to
 * everyone else, so the validation here can't be bypassed with direct collection requests.
 *
 * Response lists are named `items` / `perEmployee`, never `rows`: NocoBase's response wrapper treats a `rows` key as
 * a paginated list and would drop the other fields.
 */
export const ATTENDANCE_TABLES = ['employeeAttendance', 'employeeAttendanceBreaks', 'attendanceCorrectionRequests', 'attendanceEvents', 'attendanceShiftFlags', 'attendanceSettings'];
/**
 * On-site verification tables: closed to the collection API for every role (kiosk rows hold credential hashes,
 * token rows hold token hashes). Admin and Manager use them only through the attendanceSecurity resource.
 */
export const ONSITE_TABLES = ['attendanceSecuritySettings', 'attendanceLocations', 'attendanceKiosks', 'attendanceQrTokens', 'attendanceQrRedemptions', 'attendanceVerificationLogs', 'attendanceSecurityAlerts'];
const SECURITY_ACTIONS = ['overview', 'logs', 'updateSettings', 'saveLocation', 'addNetwork', 'removeNetwork', 'createEnrollment', 'setKioskStatus'];
const KIOSK_ACTIONS = ['status', 'enroll', 'token', 'forget'];
const SELF_ACTIONS = ['me', 'clockIn', 'clockOut', 'clockOutCheck', 'startBreak', 'endBreak', 'history', 'requestCorrection', 'stats'];
const MANAGER_ACTIONS = ['list', 'summary', 'exportCsv', 'requests', 'review', 'correct', 'auditTrail', 'settings', 'updateSettings'];

export function registerAttendance(app: Application, service: () => AttendanceService) {
  const mutating = new FixedWindowLimiter(20, 60 * 1000); // per user: clock / break / request actions
  const reads = new FixedWindowLimiter(240, 60 * 1000);
  const values = (ctx: any) => ({ ...(ctx.action.params || {}), ...(ctx.action.params.values || {}) });
  const run = (kind: 'mutate' | 'read', handler: (ctx: any) => Promise<any>) => async (ctx: any, next: any) => {
    try {
      const userId = ctx.state?.currentUser?.id;
      if (!userId) throw new AttendanceError('unauthenticated', 'Please sign in.', 401);
      const verdict = (kind === 'mutate' ? mutating : reads).hit(String(userId));
      if (!verdict.allowed) throw new AttendanceError('rate_limited', 'Too many attendance requests. Please wait a moment.', 429);
      ctx.body = await handler(ctx);
    } catch (error: any) {
      const known = error instanceof AttendanceError ? error : null;
      if (!known) app.logger.error('attendance: request failed', { action: ctx.action?.actionName, error: error instanceof Error ? error.message : 'unknown error' });
      ctx.throw(known ? known.status : 500, known ? known.message : 'Attendance is temporarily unavailable. Please try again.', { code: known ? known.code : 'error' });
    }
    await next();
  };
  // Kiosk endpoints: public, authenticated by the kiosk's HttpOnly credential cookie (checked in the service).
  const kioskReads = new FixedWindowLimiter(60, 60 * 1000); // per IP (a kiosk asks every ~20 s)
  const enrollAttempts = new FixedWindowLimiter(10, 15 * 60 * 1000); // per IP: guessing codes is pointless
  const kiosk = (limiter: FixedWindowLimiter, handler: (ctx: any) => Promise<any> | any) => async (ctx: any, next: any) => {
    try {
      const ip = service().onsite.clientIp(ctx) || 'unknown';
      if (!limiter.hit(ip).allowed) throw new AttendanceError('rate_limited', 'Too many requests from this device. Please wait a moment.', 429);
      ctx.set('Cache-Control', 'no-store');
      ctx.body = await handler(ctx);
    } catch (error: any) {
      const known = error instanceof AttendanceError ? error : null;
      if (!known) app.logger.error('attendance kiosk: request failed', { action: ctx.action?.actionName, error: error instanceof Error ? error.message : 'unknown error' });
      ctx.throw(known ? known.status : 500, known ? known.message : 'The kiosk service is temporarily unavailable.', { code: known ? known.code : 'error' });
    }
    await next();
  };
  const s = service;
  app.resourceManager.define({
    name: 'attendance',
    actions: {
      me: run('read', (ctx) => s().me(ctx)),
      clockIn: run('mutate', (ctx) => s().clockIn(ctx)),
      clockOutCheck: run('read', (ctx) => s().clockOutCheck(ctx)),
      clockOut: run('mutate', (ctx) => s().clockOut(ctx, values(ctx))),
      startBreak: run('mutate', (ctx) => s().startBreak(ctx)),
      endBreak: run('mutate', (ctx) => s().endBreak(ctx)),
      history: run('read', (ctx) => s().history(ctx, values(ctx))),
      requestCorrection: run('mutate', (ctx) => s().requestCorrection(ctx, values(ctx))),
      stats: run('read', (ctx) => s().stats(ctx, values(ctx))),
      list: run('read', (ctx) => s().list(ctx, values(ctx))),
      summary: run('read', (ctx) => s().summary(ctx, values(ctx))),
      exportCsv: run('read', (ctx) => s().exportCsv(ctx, values(ctx))),
      requests: run('read', (ctx) => s().requests(ctx, values(ctx))),
      auditTrail: run('read', (ctx) => s().auditTrail(ctx, values(ctx))),
      review: run('mutate', (ctx) => s().review(ctx, values(ctx))),
      correct: run('mutate', (ctx) => s().correct(ctx, values(ctx))),
      settings: run('read', (ctx) => s().getSettings(ctx)),
      updateSettings: run('mutate', (ctx) => s().updateSettings(ctx, values(ctx))),
    },
  });
  app.acl.allow('attendance', [...SELF_ACTIONS, ...MANAGER_ACTIONS], 'loggedIn');

  app.resourceManager.define({
    name: 'attendanceSecurity',
    actions: {
      overview: run('read', (ctx) => s().onsite.overview(ctx)),
      logs: run('read', (ctx) => s().onsite.logs(ctx, values(ctx))),
      updateSettings: run('mutate', (ctx) => s().onsite.updateSettings(ctx, values(ctx))),
      saveLocation: run('mutate', (ctx) => s().onsite.saveLocation(ctx, values(ctx))),
      addNetwork: run('mutate', (ctx) => s().onsite.addNetwork(ctx, values(ctx))),
      removeNetwork: run('mutate', (ctx) => s().onsite.removeNetwork(ctx, values(ctx))),
      createEnrollment: run('mutate', (ctx) => s().onsite.createEnrollment(ctx, values(ctx))),
      setKioskStatus: run('mutate', (ctx) => s().onsite.setKioskStatus(ctx, values(ctx))),
    },
  });
  // Signed-in only; Admin (changes) / Admin + Manager (views) is enforced in the service.
  app.acl.allow('attendanceSecurity', SECURITY_ACTIONS, 'loggedIn');

  app.resourceManager.define({
    name: 'attendanceKiosk',
    actions: {
      status: kiosk(kioskReads, (ctx) => s().onsite.kioskStatus(ctx)),
      token: kiosk(kioskReads, (ctx) => s().onsite.kioskToken(ctx)),
      enroll: kiosk(enrollAttempts, (ctx) => s().onsite.kioskEnroll(ctx, values(ctx))),
      forget: kiosk(kioskReads, (ctx) => s().onsite.kioskForget(ctx)),
    },
  });
  // The kiosk has no NocoBase user or role: these four actions are all it can reach.
  app.acl.allow('attendanceKiosk', KIOSK_ACTIONS, 'public');

  const rolesOf = (ctx: any): string[] => (ctx.state?.currentRoles?.length ? ctx.state.currentRoles : [ctx.state?.currentRole || 'anonymous']);
  const readers = (ctx: any) => rolesOf(ctx).some((r) => ['root', 'admin', 'manager'].includes(r));
  for (const table of ATTENDANCE_TABLES) app.acl.allow(table, ['list', 'get'], readers as any);
  app.acl.use(
    async (ctx: any, next: () => Promise<any>) => {
      const resource = ctx.permission?.resourceName;
      if (resource && ONSITE_TABLES.includes(resource)) ctx.throw(403, 'No permissions');
      if (resource && ATTENDANCE_TABLES.includes(resource)) {
        if (!['list', 'get'].includes(ctx.permission?.actionName) || !readers(ctx)) ctx.throw(403, 'No permissions');
      }
      await next();
    },
    { tag: 'attendance-tables-guard', before: 'allow-manager' },
  );
}

export async function ensureAttendanceTables(app: Application) {
  const db: any = app.db;
  for (const name of [...ATTENDANCE_TABLES, ...ONSITE_TABLES]) {
    const collection = db.getCollection(name);
    if (collection && !(await collection.existsInDb())) {
      await collection.sync();
      app.logger.info(`attendance: created the ${name} table`);
    }
  }
  const settings = db.getRepository('attendanceSettings');
  if (settings && !(await settings.findOne({}))) await settings.create({ values: {} });
  const security = db.getRepository('attendanceSecuritySettings');
  if (security && !(await security.findOne({}))) await security.create({ values: {} });
}
