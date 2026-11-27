import { Plugin } from '@nocobase/server';
import sql from 'mssql';
import { associationFieldGuard } from './association-field-guard';
import { ensureChangeEventsTable, registerAppointmentChangeAcl, registerAppointmentChangeHooks } from './appointment-changes';
import { currentRoles, financialGuard, isFinanciallyRestricted } from './financial-guard';
import { staffWorkspaceResource } from './staff-workspace';

const appointmentCalendarColor = (status: string, staffId: unknown) => {
  if (status === 'cancelled') return 'cancelled';
  if (!staffId) return 'unassigned';
  return ['scheduled', 'confirmed', 'inProgress', 'completed', 'cancelled', 'noShow'].includes(status)
    ? status
    : 'scheduled';
};

const strikeThrough = (value: string) => [...value].map((character) => character.trim() ? `${character}\u0336` : character).join('');

export class PluginCrmServer extends Plugin {
  async afterAdd() {}

  async beforeLoad() {
    // Cancellations and reschedules: change history, and stopping / moving pending reminders (appointment-changes.ts).
    registerAppointmentChangeHooks(this.app);

    // Keep a month/day sort key (MMDD) so the customer list can be ordered by
    // upcoming birthday regardless of birth year.
    this.db.on('customers.beforeSave', (model: any) => {
      const dob = model.get('dateOfBirth');
      const match = typeof dob === 'string' ? dob.match(/^\d{4}-(\d{2})-(\d{2})/) : null;
      model.set('birthMonthDay', match ? Number(match[1] + match[2]) : null);
    });

    // A booked service starts from the service's own price and duration. Staff can still change
    // them per booking; they are only filled in when left blank.
    this.db.on('appointmentServices.beforeSave', async (model: any, options: any) => {
      const serviceId = model.get('serviceId');
      if (!serviceId) return;
      const missingPrice = model.get('priceAtBooking') == null;
      const missingDuration = model.get('durationAtBooking') == null;
      if (!missingPrice && !missingDuration) return;
      const service = await this.db.getRepository('services').findOne({ filterByTk: serviceId, transaction: options?.transaction });
      if (!service) return;
      if (missingPrice) model.set('priceAtBooking', service.get('price'));
      if (missingDuration) model.set('durationAtBooking', service.get('durationMinutes'));
    });

    // Build the calendar label before the appointment is persisted. A collection workflow also
    // maintains this field, but that runs after the create response; the calendar would briefly
    // render the new event as "N/A" until a manual refresh. Setting it here makes the first
    // response complete while keeping the label correct for later staff/customer changes.
    this.db.on('appointments.beforeSave', async (model: any, options: any) => {
      const customerId = model.get('customerId');
      const staffId = model.get('staffId');
      const transaction = options?.transaction;
      const [customer, staff] = await Promise.all([
        customerId
          ? this.db.getRepository('customers').findOne({ filterByTk: customerId, fields: ['firstName'], transaction })
          : null,
        staffId
          ? this.db.getRepository('staff').findOne({ filterByTk: staffId, fields: ['firstName'], transaction })
          : null,
      ]);
      const customerName = customer?.get('firstName')?.trim() || 'Customer';
      const staffName = staff?.get('firstName')?.trim() || 'Unassigned';
      const title = `${customerName} – ${staffName}`;
      model.set('calendarTitle', model.get('status') === 'cancelled' ? strikeThrough(title) : title);
      model.set('calendarColor', appointmentCalendarColor(model.get('status'), staffId));
    });

    // Visits = completed appointments. Recount after the appointment commits so
    // we never query on a second pooled connection inside its transaction.
    const recount = (customerId: any, options: any) => {
      if (!customerId) return;
      const run = async () => {
        try {
          const count = await this.db.getRepository('appointments').count({ filter: { customerId, status: 'completed' } });
          await this.db.getRepository('customers').update({ filterByTk: customerId, values: { visitCount: count }, hooks: false });
        } catch (error) {
          this.app.logger.error(error);
        }
      };
      if (options?.transaction?.afterCommit) options.transaction.afterCommit(run);
      else run();
    };
    this.db.on('appointments.afterSave', (model: any, options: any) => {
      recount(model.get('customerId'), options);
      const previous = model.previous?.('customerId');
      if (previous && String(previous) !== String(model.get('customerId'))) recount(previous, options);
    });
    this.db.on('appointments.afterDestroy', (model: any, options: any) => recount(model.get('customerId'), options));
  }

  async load() {
    registerAppointmentChangeAcl(this.app);
    this.app.on('beforeStart', () => ensureChangeEventsTable(this.app));
    // RBAC: trim related records to the fields the current role may see on their own collection.
    this.app.dataSourceManager.use(associationFieldGuard(this.app), { tag: 'rbac-association-fields', after: 'acl' });
    // RBAC: no revenue or other financial data for Staff/Member, however it is requested (see financial-guard.ts).
    this.app.dataSourceManager.use(financialGuard(this.app), { tag: 'rbac-financial-data', after: 'acl' });
    // Lets pages ask whether to show financial widgets. Display only: the data itself is guarded above.
    this.app.resourceManager.define({
      name: 'crmAccess',
      actions: {
        get: async (ctx: any, next: () => Promise<any>) => {
          ctx.body = { financial: !isFinanciallyRestricted(currentRoles(ctx)) };
          await next();
        },
      },
    });
    this.app.acl.allow('crmAccess', 'get', 'loggedIn');
    // "My Workspace": the signed-in technician's own appointments, shifts, customers, notes and metrics.
    this.app.resourceManager.define(staffWorkspaceResource(this.app));
    this.app.acl.allow('staffWorkspace', 'get', 'loggedIn');

    const server = process.env.AZURE_SQL_SERVER;
    const database = process.env.AZURE_SQL_DATABASE;
    const user = process.env.AZURE_SQL_USER;
    const password = process.env.AZURE_SQL_PASSWORD;
    if (!server || !database || !user || !password) {
      this.app.logger.info('CRM Azure SQL connector is not configured; skipping connection.');
      return;
    }
    try {
      const pool = await sql.connect({
        server,
        database,
        user,
        password,
        port: Number(process.env.AZURE_SQL_PORT || 1433),
        options: {
          encrypt: true,
          trustServerCertificate: false,
        },
      });

      const result = await pool.request().query('SELECT 1 AS connected');

      this.app.logger.info('CRM Azure SQL connection verified.', { rows: result.recordset.length });
    } catch (error) {
      this.app.logger.warn('CRM Azure SQL connection failed.', { error: error instanceof Error ? error.message : 'unknown error' });
    }
  }

  async install() {}

  async afterEnable() {}

  async afterDisable() {}

  async remove() {}
}

export default PluginCrmServer;
