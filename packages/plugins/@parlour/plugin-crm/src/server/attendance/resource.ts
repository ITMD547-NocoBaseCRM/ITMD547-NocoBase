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
      ctx.throw(known ? known.status : 500, known ? known.message : 'Attendance is temporarily unavailable. Please try again.');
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

  const rolesOf = (ctx: any): string[] => (ctx.state?.currentRoles?.length ? ctx.state.currentRoles : [ctx.state?.currentRole || 'anonymous']);
  const readers = (ctx: any) => rolesOf(ctx).some((r) => ['root', 'admin', 'manager'].includes(r));
  for (const table of ATTENDANCE_TABLES) app.acl.allow(table, ['list', 'get'], readers as any);
  app.acl.use(
    async (ctx: any, next: () => Promise<any>) => {
      const resource = ctx.permission?.resourceName;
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
  for (const name of ATTENDANCE_TABLES) {
    const collection = db.getCollection(name);
    if (collection && !(await collection.existsInDb())) {
      await collection.sync();
      app.logger.info(`attendance: created the ${name} table`);
    }
  }
  const settings = db.getRepository('attendanceSettings');
  if (settings && !(await settings.findOne({}))) await settings.create({ values: {} });
}
