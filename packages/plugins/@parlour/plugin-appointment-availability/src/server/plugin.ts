import { Plugin } from '@nocobase/server';
import { AvailabilityError, AvailabilityService } from './availability-service';
import { readBookingRules } from './booking-rules';

export class PluginAppointmentAvailabilityServer extends Plugin {
  private get availability() {
    // Plugin fields are initialized before NocoBase assigns the database handle.
    // Resolve it at request/lifecycle time instead of retaining an undefined handle.
    return new AvailabilityService(this.db);
  }

  async beforeLoad() {
    this.db.on('appointments.beforeCreate', async (model: any, options: any) => this.validateAppointment(model, options));
    this.db.on('appointments.beforeUpdate', async (model: any, options: any) => this.validateAppointment(model, options));
    this.db.on('appointmentServices.beforeCreate', async (model: any, options: any) => this.validateAppointmentService(model, options));
    this.db.on('appointmentServices.beforeUpdate', async (model: any, options: any) => this.validateAppointmentService(model, options));
    // Employee ↔ service assignments: only active services can be newly assigned (existing assignments are kept).
    this.db.on('staffServices.beforeCreate', async (model: any, options: any) => this.validateServiceAssignment([model], options));
    this.db.on('staffServices.beforeBulkCreate', async (models: any, options: any) => this.validateServiceAssignment(models, options));
    // The calendar paints a newly created/updated event from the mutation response before it
    // performs another list request. Populate its title before persistence so that first paint
    // contains the staff name instead of the calendar renderer's "N/A" fallback.
    this.db.on('employeeShifts.beforeSave', async (model: any, options: any) => {
      const staffId = model.get?.('staffId');
      if (!staffId) return;
      const staff = await this.db.getRepository('staff').findOne({
        filterByTk: staffId,
        fields: ['firstName', 'lastName'],
        transaction: options?.transaction,
      });
      const staffName = [staff?.get('firstName'), staff?.get('lastName')].filter(Boolean).join(' ').trim();
      if (!staffName) return;
      model.set('calendarTitle', model.get?.('status') === 'onLeave' ? `On leave — ${staffName}` : staffName);
    });
    this.db.on('employeeShifts.beforeUpdate', async (model: any, options: any) => {
      const values = model.get ? model.get() : model;
      const changed = ['staffId', 'startTime', 'endTime', 'status'].some((field) => model.changed?.(field));
      if (!changed) return;
      const previous = { ...values };
      for (const field of ['staffId', 'startTime', 'endTime', 'status']) if (model.changed?.(field)) previous[field] = model.previous(field);
      const service = new AvailabilityService(this.db, options?.transaction);
      await service.lockStaff([previous.staffId, values.staffId]);
      await service.assertShiftChange(values, previous);
    });
    this.db.on('employeeShifts.beforeDestroy', async (model: any, options: any) => {
      const values = model.get ? model.get() : model;
      const service = new AvailabilityService(this.db, options?.transaction);
      await service.lockStaff([values.staffId]);
      await service.assertShiftChange(null, values, true);
    });
    this.db.on('employeeShifts.beforeBulkDestroy', async (options: any) => {
      const rows = await this.db.getModel('employeeShifts').findAll({ where: options.where, transaction: options.transaction });
      const removedIds = rows.map((row: any) => row.get('id'));
      const service = new AvailabilityService(this.db, options.transaction);
      await service.lockStaff(rows.map((row: any) => row.get('staffId')));
      for (const row of rows) await service.assertShiftChange(null, row.get({ plain: true }), true, removedIds);
    });
    this.db.on('staff.beforeUpdate', async (model: any, options: any) => {
      if (model.changed?.('active')) {
        const values = model.get ? model.get() : model;
        const service = new AvailabilityService(this.db, options?.transaction);
        await service.lockStaff([values.id]);
        await service.assertStaffChange(values);
      }
    });
    this.db.on('staffAvailabilityLeaves.beforeCreate', async (model: any, options: any) => this.validateLeave(model, options));
    this.db.on('staffAvailabilityLeaves.beforeUpdate', async (model: any, options: any) => this.validateLeave(model, options));
    this.db.on('staffAvailabilityLeaves.afterCreate', async (model: any, options: any) => new AvailabilityService(this.db, options?.transaction).applyLeaveToEmployeeShifts(model));
    this.db.on('staffAvailabilityLeaves.afterUpdate', async (model: any, options: any) => {
      const service = new AvailabilityService(this.db, options?.transaction);
      await service.clearLeaveProjection(model);
      await service.applyLeaveToEmployeeShifts(model);
    });
    this.db.on('staffAvailabilityLeaves.afterDestroy', async (model: any, options: any) => new AvailabilityService(this.db, options?.transaction).clearLeaveProjection(model));
    this.db.on('staffAvailabilityOverrides.beforeCreate', async (model: any, options: any) => this.validateOverride(model, options));
    this.db.on('staffAvailabilityOverrides.beforeUpdate', async (model: any, options: any) => this.validateOverride(model, options));
    this.db.on('staffAvailabilityOverrides.beforeDestroy', async (model: any, options: any) => {
      const values = model.get ? model.get() : model;
      const service = new AvailabilityService(this.db, options?.transaction);
      await service.lockStaff([values.staffId]);
      await service.assertOverrideChange(null, values, true);
    });
    this.db.on('staffAvailabilityOverrides.beforeBulkDestroy', async (options: any) => {
      const rows = await this.db.getModel('staffAvailabilityOverrides').findAll({ where: options.where, transaction: options.transaction });
      const removedIds = rows.map((row: any) => row.get('id'));
      const service = new AvailabilityService(this.db, options.transaction);
      await service.lockStaff(rows.map((row: any) => row.get('staffId')));
      for (const row of rows) await service.assertOverrideChange(null, row.get({ plain: true }), true, removedIds);
    });
    this.db.on('staffAvailabilitySchedules.afterCreate', async (model: any, options: any) => {
      // Run after the insert commits: querying on a second pooled connection
      // while the create transaction still holds one exhausts the pool.
      const values = model.get ? model.get() : model;
      const project = async () => {
        try {
          await this.availability.projectScheduleToEmployeeShifts(model);
          await this.availability.applyExistingLeaves(values.staffId);
        } catch (error) {
          this.app.logger.error(error);
        }
      };
      if (options?.transaction?.afterCommit) options.transaction.afterCommit(project);
      else await project();
    });
    this.db.on('staffAvailabilitySchedules.afterUpdate', async (model: any, options: any) => {
      const service = new AvailabilityService(this.db, options?.transaction);
      const values = model.get ? model.get() : model;
      await service.lockStaff([values.staffId, model.previous?.('staffId')]);
      await service.reconcileScheduleProjection(model);
    });
    this.db.on('staffAvailabilitySchedules.afterDestroy', async (model: any, options: any) => new AvailabilityService(this.db, options?.transaction).clearScheduleProjection(model));
  }

  async load() {
    // Shared with the public online-booking API (welcome-page plugin): one availability engine for every booking path.
    (this.app as any).appointmentAvailability = { service: (transaction?: any) => new AvailabilityService(this.db, transaction), readBookingRules };
    // Native request-interception workflows run after parseVariables. Check saved
    // leave first, after ACL, so their generic "another shift" toast cannot mask it.
    this.app.resourceManager.use(async (ctx: any, next: any) => {
      const action = ctx.action;
      if (action?.resourceName === 'employeeShifts'
        && ['create', 'update'].includes(action.actionName)
        && (!ctx.dataSource || ctx.dataSource.name === 'main')) {
        try {
          const conflicts = await this.validateShiftRequest(action, ctx.get?.('x-availability-leave-override') === 'true');
          if (conflicts.length) {
            const values = action.params.values || (action.params.values = {});
            const notes = String(values.notes || '').trim();
            const markers = [...new Set(conflicts.flatMap((conflict) => conflict.leaveIds))]
              .map((id) => `[Leave override ${id}]`)
              .filter((marker) => !notes.includes(marker));
            if (markers.length) values.notes = [notes, ...markers].filter(Boolean).join(' ');
          }
        } catch (error) {
          this.respondAvailabilityError(ctx, error);
        }
      }
      await next();
    }, { tag: 'appointmentAvailabilityShiftLeave', after: 'acl', before: 'parseVariables' });
    this.app.resourceManager.define({
      name: 'appointmentAvailability',
      actions: {
        availableStaff: async (ctx: any, next: any) => {
          try {
            ctx.body = await this.availability.availableStaff(ctx.action.params.values || ctx.action.params);
          } catch (error) {
            this.respondAvailabilityError(ctx, error);
          }
          await next();
        },
        slots: async (ctx: any, next: any) => {
          try {
            const values = ctx.action.params.values || ctx.action.params;
            if (!values.staffId || !/^\d{4}-\d{2}-\d{2}$/.test(values.date || '')) ctx.throw(400, 'Staff and date are required.');
            ctx.body = await this.availability.slots(values);
          } catch (error) {
            this.respondAvailabilityError(ctx, error);
          }
          await next();
        },
        leaveConflicts: async (ctx: any, next: any) => {
          try {
            const values = ctx.action.params.values || ctx.action.params;
            if (!values.staffId || !values.startTime || !values.endTime) ctx.throw(400, 'Staff and leave period are required.');
            ctx.body = { appointments: await this.availability.leaveConflicts(values) };
          } catch (error) {
            this.respondAvailabilityError(ctx, error);
          }
          await next();
        },
        shiftLeaveConflict: async (ctx: any, next: any) => {
          try {
            const values = ctx.action.params.values || ctx.action.params;
            const conflict = await this.availability.shiftLeaveConflict(this.normalizedShift(values));
            ctx.body = { conflict };
          } catch (error) {
            this.respondAvailabilityError(ctx, error);
          }
          await next();
        },
        check: async (ctx: any, next: any) => {
          try {
            await this.availability.assertAvailable(ctx.action.params.values || ctx.action.params);
            ctx.body = { available: true };
          } catch (error) {
            this.respondAvailabilityError(ctx, error);
          }
          await next();
        },
      },
    });
    // RBAC: the helpers are open to signed-in users, but each one only answers roles that may already read the
    // data it is about (appointments for booking checks, employee shifts for leave checks). The availability
    // tables themselves follow normal role permissions (they used to be open to every signed-in user).
    this.app.acl.allow('appointmentAvailability', ['slots', 'check', 'leaveConflicts', 'shiftLeaveConflict', 'availableStaff'], 'loggedIn');
    const NEEDS: Record<string, [string, string]> = {
      availableStaff: ['appointments', 'create'],
      slots: ['appointments', 'create'],
      check: ['appointments', 'create'],
      leaveConflicts: ['employeeShifts', 'list'],
      shiftLeaveConflict: ['employeeShifts', 'list'],
    };
    this.app.acl.use(
      async (ctx: any, next: () => Promise<any>) => {
        if (ctx.permission?.resourceName === 'appointmentAvailability') {
          const need = NEEDS[ctx.permission.actionName];
          const roles: string[] = ctx.state.currentRoles?.length ? ctx.state.currentRoles : [ctx.state.currentRole].filter(Boolean);
          const can = (role: string, resource: string, action: string) =>
            role === 'root' || !!this.app.acl.can({ role, resource, action }) || (action === 'create' && !!this.app.acl.can({ role, resource, action: 'update' }));
          if (!need || !roles.some((role) => can(role, need[0], need[1]))) ctx.throw(403, 'No permissions');
        }
        await next();
      },
      { tag: 'appointment-availability-guard', before: 'allow-manager' },
    );
  }

  async install() {
    const repo = this.db.getRepository('appointmentAvailabilitySettings');
    if (!await repo.findOne({})) await repo.create({ values: { timeZone: 'America/Chicago', slotIntervalMinutes: 15, defaultDurationMinutes: 60 } });
  }

  async afterEnable() {
    await this.availability.projectExistingSchedules();
    await this.availability.applyExistingLeaves();
  }

  private serviceIdsFromLines(value: unknown): string[] | null {
    const lines = Array.isArray(value)
      ? value
      : Array.isArray((value as any)?.data)
        ? (value as any).data
        : Array.isArray((value as any)?.value)
          ? (value as any).value
        : null;
    if (!lines) return null;
    const ids = new Set<string>();
    for (const line of lines as unknown[]) {
      const id: unknown = line && typeof line === 'object'
        ? (line as any)?.serviceId?.id ?? (line as any)?.serviceId ?? (line as any)?.service?.id ?? (line as any)?.id ?? (line as any)?.value
        : line;
      if (id != null && id !== '') ids.add(String(id));
    }
    return [...ids];
  }

  private submittedServiceIds(values: any, model: any): string[] | null {
    const appointmentServices = this.serviceIdsFromLines(values.appointmentServices);
    const selectedServices = [
      this.serviceIdsFromLines(values.selectedServices),
      this.serviceIdsFromLines(values.selectedServiceIds),
    ].filter((ids): ids is string[] => ids !== null);
    const selectionChanged = model.isNewRecord === true
      || model.changed?.('selectedServices')
      || model.changed?.('selectedServiceIds');
    if (model.isNewRecord === true || selectionChanged) {
      if (appointmentServices !== null || selectedServices.length) {
        return [...new Set([...(appointmentServices || []), ...selectedServices.flat()])];
      }
      if (model.isNewRecord === true) return [];
    }
    return appointmentServices;
  }

  private async validateServiceAssignment(models: any[], options: any = {}) {
    const ids = [...new Set((models || []).map((m: any) => (m?.get ? m.get('serviceId') : m?.serviceId)).filter((id: any) => id != null && id !== '').map(String))];
    if (!ids.length) return;
    const services = await this.db.getRepository('services').find({ filter: { id: { $in: ids } }, fields: ['id', 'name', 'active'], transaction: options?.transaction });
    const inactive = services.filter((s: any) => s.get('active') === false).map((s: any) => s.get('name'));
    if (inactive.length) throw new AvailabilityError(`Inactive services cannot be assigned: ${inactive.join(', ')}.`);
    if (services.length < ids.length) throw new AvailabilityError('A selected service no longer exists.');
  }

  private async validateAppointment(model: any, options: any = {}) {
    const values = model.get ? model.get() : model;
    const isExisting = model.isNewRecord !== true && values.id != null;
    const reactivated = model.changed?.('status') && ['cancelled', 'noShow'].includes(model.previous?.('status')) && !['cancelled', 'noShow'].includes(values.status);
    const schedulingChanged = !isExisting || reactivated || ['staffId', 'startTime', 'endTime', 'selectedServices', 'selectedServiceIds'].some((field) => model.changed?.(field));
    if (!schedulingChanged) return;
    if (['cancelled', 'noShow'].includes(values.status)) return;
    if (!values.staffId) {
      // Unassigned appointments: no staff checks, but service days (e.g. Sunday-only) still apply.
      await this.availability.assertServicesBookable(this.submittedServiceIds(values, model) ?? [], values.startTime, options?.transaction);
      return;
    }
    try {
      const submittedServiceIds = this.submittedServiceIds(values, model);
      const serviceIds = submittedServiceIds ?? (isExisting
        ? await this.availability.appointmentServiceIds(values.id, options?.transaction)
        : []);
      const service = new AvailabilityService(this.db, options?.transaction);
      await service.lockStaff([values.staffId, model.previous?.('staffId')]);
      await this.availability.assertAvailable({
        staffId: values.staffId,
        startTime: values.startTime,
        endTime: values.endTime,
        excludeAppointmentId: values.id,
        serviceIds,
        transaction: options?.transaction,
      });
    } catch (error) {
      if (error instanceof AvailabilityError) throw error;
      this.app.logger.error('Appointment availability validation failed', { error: error instanceof Error ? error.message : 'unknown error' });
      throw new AvailabilityError('Availability could not be verified. Please try again.');
    }
  }

  private async validateAppointmentService(model: any, options: any = {}) {
    const values = model.get ? model.get() : model;
    const isExisting = model.isNewRecord !== true && values.id != null;
    const serviceLinkChanged = !isExisting || model.changed?.('appointmentId') || model.changed?.('serviceId');
    if (!serviceLinkChanged || !values.appointmentId || !values.serviceId) return;

    const appointment = await this.db.getRepository('appointments').findOne({
      filterByTk: values.appointmentId,
      fields: ['staffId', 'status'],
      ...(options?.transaction ? { transaction: options.transaction } : {}),
    });
    if (!appointment) throw new AvailabilityError('The appointment could not be found while validating its service.');
    const appointmentValues = appointment.get ? appointment.get() : appointment;
    if (!appointmentValues.staffId || ['cancelled', 'noShow'].includes(appointmentValues.status)) return;

    try {
      await this.availability.assertStaffProvidesServices(
        appointmentValues.staffId,
        [values.serviceId],
        options?.transaction,
      );
    } catch (error) {
      if (error instanceof AvailabilityError) throw error;
      this.app.logger.error('Appointment service eligibility validation failed', { error: error instanceof Error ? error.message : 'unknown error' });
      throw new AvailabilityError('Service eligibility could not be verified. Please try again.');
    }
  }

  private normalizedShift(values: any, previous: any = {}) {
    const shift = { ...previous, ...values };
    if (Object.prototype.hasOwnProperty.call(values, 'staff')) {
      shift.staffId = values.staff && typeof values.staff === 'object' ? values.staff.id : values.staff;
    }
    return shift;
  }

  private async validateShiftRequest(action: any, allowLeaveOverride = false) {
    const { values = {}, filterByTk, filter } = action.params || {};
    const fields = ['staffId', 'staff', 'startTime', 'endTime', 'status'];
    if (action.actionName === 'update' && !fields.some((field) => Object.prototype.hasOwnProperty.call(values, field))) return [];
    const previous = action.actionName === 'create' ? [{}] : await this.db.getRepository('employeeShifts').find({
      ...(filterByTk != null ? { filterByTk } : {}), ...(filter ? { filter } : {}),
    });
    const conflicts = [];
    for (const row of previous) {
      const shift = this.normalizedShift(values, row.get ? row.get({ plain: true }) : row);
      const conflict = await this.availability.shiftLeaveConflict(shift);
      if (conflict) {
        if (!allowLeaveOverride) throw new AvailabilityError(conflict.message);
        conflicts.push(conflict);
      }
    }
    return conflicts;
  }

  private async validateLeave(model: any, options?: any) {
    const values = model.get ? model.get() : model;
    const start = new Date(values.startTime);
    const end = new Date(values.endTime);
    if (!values.staffId || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) throw new AvailabilityError('Leave must have a valid start and end time.');
    const service = new AvailabilityService(this.db, options?.transaction);
    await service.lockStaff([values.staffId, model.previous?.('staffId')]);
    await service.assertNoAppointmentsWouldBeInvalidated(values.staffId, start, end);
  }

  private async validateOverride(model: any, options?: any) {
    const values = model.get ? model.get() : model;
    if (!values.staffId || !values.date) throw new AvailabilityError('Choose staff and a valid date for the override.');
    const previous = { ...values };
    for (const field of ['staffId', 'date', 'isWorking', 'periods']) if (model.changed?.(field)) previous[field] = model.previous(field);
    const service = new AvailabilityService(this.db, options?.transaction);
    await service.lockStaff([values.staffId, previous.staffId]);
    await service.assertOverrideChange(values, previous);
  }

  private respondAvailabilityError(ctx: any, error: unknown) {
    if (error instanceof AvailabilityError) ctx.throw(409, error.message);
    this.app.logger.error('Availability request failed', { error: error instanceof Error ? error.message : 'unknown error' });
    ctx.throw(503, 'Availability is temporarily unavailable. Please retry.');
  }
}

export default PluginAppointmentAvailabilityServer;
