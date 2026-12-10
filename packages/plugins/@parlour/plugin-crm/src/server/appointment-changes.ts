import type { Application } from '@nocobase/server';

/**
 * Appointment cancellations and reschedules, whatever made them:
 * - records one row in `appointmentChangeEvents` (who, source, reason, previous status / time / technician);
 * - stops pending appointment reminders of a cancelled appointment;
 * - moves pending reminders of a rescheduled appointment to the new time (only appointments that had reminders).
 *
 * A caller that already knows the source (the public booking page) sets `transaction.__bwAppointmentChange`
 * = { source, actorLabel, reason } on the transaction it updates the appointment in. Otherwise the source is
 * the role of the signed-in user making the request (Admin, Manager, Receptionist, ...), or "system".
 */
export const CHANGE_EVENTS = 'appointmentChangeEvents';
const ACTIVE = ['scheduled', 'confirmed', 'inProgress'];
const READ_ROLES = ['root', 'admin', 'manager', 'receptionist'];

const plain = (row: any) => (row?.get ? row.get({ plain: true }) : row);

export function registerAppointmentChangeHooks(app: Application) {
  const db: any = app.db;
  db.on('appointments.afterUpdate', async (model: any, options: any) => {
    const statusChanged = model.changed?.('status');
    const timeChanged = model.changed?.('startTime') || model.changed?.('endTime');
    const staffChanged = model.changed?.('staffId');
    if (!statusChanged && !timeChanged && !staffChanged) return;
    const previousStatus = statusChanged ? model.previous('status') : model.get('status');
    const status = model.get('status');
    let action: string | null = null;
    if (statusChanged && status === 'cancelled' && previousStatus !== 'cancelled') action = 'cancelled';
    else if (statusChanged && previousStatus === 'cancelled' && status !== 'cancelled') action = 'reinstated';
    else if ((timeChanged || staffChanged) && status !== 'cancelled') action = 'rescheduled';
    if (!action) return;

    const transaction = options?.transaction;
    const given = transaction?.__bwAppointmentChange || null;
    const ctx = options?.context;
    const roles: string[] = ctx?.state?.currentRoles?.length ? ctx.state.currentRoles : [ctx?.state?.currentRole].filter(Boolean);
    const role = roles.find((r) => ['admin', 'manager', 'receptionist', 'staff'].includes(r)) || (roles.includes('root') ? 'admin' : null);
    const user = ctx?.state?.currentUser;
    const id = model.get('id');
    await db.getRepository(CHANGE_EVENTS).create({
      values: {
        appointmentId: id,
        action,
        source: given?.source || role || 'system',
        actorUserId: given ? null : user?.id ?? null,
        actorLabel: given?.actorLabel || (user ? user.nickname || user.username || user.email || `User ${user.id}` : null),
        reason: given?.reason || null,
        previousStatus,
        newStatus: status,
        previousStartTime: timeChanged ? model.previous('startTime') : model.get('startTime'),
        previousEndTime: timeChanged ? model.previous('endTime') : model.get('endTime'),
        newStartTime: model.get('startTime'),
        newEndTime: model.get('endTime'),
        previousStaffId: staffChanged ? model.previous('staffId') : model.get('staffId'),
        newStaffId: model.get('staffId'),
      },
      transaction,
    });

    const reminders = db.getModel('appointmentReminders');
    if (!reminders) return;
    if (action === 'cancelled') {
      await reminders.update({ status: 'cancelled' }, { where: { appointmentId: id, status: 'pending' }, transaction });
    } else if (action === 'rescheduled' && timeChanged && ACTIVE.includes(status)) {
      const pending = await reminders.findAll({ where: { appointmentId: id, status: 'pending' }, transaction });
      if (!pending.length) return;
      await reminders.update({ status: 'cancelled' }, { where: { appointmentId: id, status: 'pending' }, transaction });
      const settings = plain(await db.getRepository('appointmentReminderSettings').findOne({ sort: ['id'], transaction }));
      if (!settings || settings.enabled === false) return;
      const start = new Date(model.get('startTime')).getTime();
      for (const key of Array.isArray(settings.enabledIntervals) ? settings.enabledIntervals : []) {
        const hours = Number(String(key).replace(/h$/, ''));
        const when = start - hours * 3600 * 1000;
        if (!Number.isFinite(hours) || hours <= 0 || when <= Date.now() + 60000) continue;
        await reminders.create({ appointmentId: id, customerId: model.get('customerId'), intervalKey: key, scheduledFor: new Date(when), status: 'pending' }, { transaction });
      }
    }
  });
}

/** History is read-only through the API, and readable by Admin, Manager and Receptionist only. */
export function registerAppointmentChangeAcl(app: Application) {
  const acl: any = app.acl;
  const rolesOf = (ctx: any): string[] => (ctx.state?.currentRoles?.length ? ctx.state.currentRoles : [ctx.state?.currentRole || 'anonymous']);
  acl.allow(CHANGE_EVENTS, ['list', 'get'], ((ctx: any) => rolesOf(ctx).some((r) => READ_ROLES.includes(r))) as any);
  acl.use(
    async (ctx: any, next: () => Promise<any>) => {
      if (ctx.permission?.resourceName === CHANGE_EVENTS) {
        if (!['list', 'get'].includes(ctx.permission?.actionName) || !rolesOf(ctx).some((r) => READ_ROLES.includes(r))) ctx.throw(403, 'No permissions');
      }
      await next();
    },
    { tag: 'appointment-change-history-guard', before: 'allow-manager' },
  );
}

export async function ensureChangeEventsTable(app: Application) {
  const collection = (app.db as any).getCollection(CHANGE_EVENTS);
  if (collection && !(await collection.existsInDb())) {
    await collection.sync();
    app.logger.info('crm: created the appointmentChangeEvents table');
  }
}
