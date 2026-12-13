import { Plugin } from '@nocobase/server';
import { BookingError, BookingService } from './booking/service';
import { normalizeReference } from './booking/lookup';
import { FixedWindowLimiter } from './booking/rate-limit';

const PUBLIC_RESOURCE = 'publicBooking';
const PUBLIC_ACTIONS = ['catalog', 'options', 'dates', 'slots', 'sendCode', 'verifyCode', 'book', 'manage', 'cancel', 'rescheduleOptions', 'reschedule', 'requestManageLink', 'paymentStatus', 'retryPayment', 'payAtStudio'];
const BOOKING_TABLES = ['onlineBookings', 'onlineBookingVerifications', 'onlineBookingRequests', 'onlineBookingSettings'];
// Admin may edit the settings row; every other booking table is read-only for Admin and closed to everyone else.
const ADMIN_EDITABLE: Record<string, string[]> = { onlineBookingSettings: ['list', 'get', 'update'] };
const SESSION_HEADER = 'x-booking-session';
const TOKEN_HEADER = 'x-booking-token';
const MIN_15 = 15 * 60 * 1000;
type LimiterKey = 'read' | 'catalog' | 'sendCodeIp' | 'sendCodeEmail' | 'verify' | 'book' | 'manage' | 'change' | 'lookupIp' | 'lookupRef';

/**
 * Public pages of the BeautyWithin portal:
 * - the welcome page at `/` (client only);
 * - the online booking page at `/booking` and the booking management page at `/booking/manage`.
 *
 * Customers have no CRM account. The booking page talks only to the `publicBooking` resource defined here; the
 * CRM collections stay closed to anonymous users, and the booking tables below are closed to every role except
 * Admin (read-only).
 */
export class PluginWelcomePageServer extends Plugin {
  private bookingService?: BookingService;
  private readonly limiters: Record<LimiterKey, FixedWindowLimiter> = {
    read: new FixedWindowLimiter(300, MIN_15),
    catalog: new FixedWindowLimiter(120, MIN_15),
    sendCodeIp: new FixedWindowLimiter(5, MIN_15),
    sendCodeEmail: new FixedWindowLimiter(3, MIN_15),
    verify: new FixedWindowLimiter(20, MIN_15),
    book: new FixedWindowLimiter(10, MIN_15),
    manage: new FixedWindowLimiter(60, MIN_15),
    change: new FixedWindowLimiter(10, MIN_15),
    // "Manage My Appointment" lookups: per IP, and per booking reference (guessing contacts for one reference).
    lookupIp: new FixedWindowLimiter(5, MIN_15),
    lookupRef: new FixedWindowLimiter(3, MIN_15),
  };

  get booking(): BookingService {
    if (!this.bookingService) this.bookingService = new BookingService(this.app);
    return this.bookingService;
  }

  async load() {
    this.registerPublicResource();
    this.registerGuard();
    // A booking paid online (confirmed by the CRM's payment service from a verified Stripe event).
    this.app.on('bw.payments.bookingPaid', ({ onlineBookingId }: any) => {
      this.booking.onPaymentConfirmed(onlineBookingId).catch((error) => this.app.logger.warn('online-booking: payment follow-up failed', { error: error instanceof Error ? error.message : 'unknown error' }));
    });
    // Deployments run `yarn start` without `nocobase upgrade`: create the booking tables on start when missing.
    this.app.on('beforeStart', async () => {
      for (const name of BOOKING_TABLES) {
        const collection = this.db.getCollection(name);
        if (collection && !(await collection.existsInDb())) {
          await collection.sync();
          this.app.logger.info(`online-booking: created the ${name} table`);
        } else if (name === 'onlineBookings' && collection) {
          // Online payment: encrypted management token kept until the confirmation email is sent.
          try {
            const qi = this.db.sequelize.getQueryInterface();
            const table = collection.model.getTableName();
            const columns = await qi.describeTable(table);
            if (!columns.pendingManageToken) {
              await qi.addColumn(table, 'pendingManageToken', { type: 'TEXT' });
              this.app.logger.info('online-booking: added onlineBookings.pendingManageToken');
            }
          } catch (error) {
            this.app.logger.warn('online-booking: could not add pendingManageToken', { error: error instanceof Error ? error.message : String(error) });
          }
        } else if (name === 'onlineBookingSettings' && collection) {
          // Settings gained a column (changeCutoffHours): add it when missing, without touching existing data.
          try {
            const qi = this.db.sequelize.getQueryInterface();
            const table = collection.model.getTableName();
            const columns = await qi.describeTable(table);
            if (!columns.changeCutoffHours) {
              await qi.addColumn(table, 'changeCutoffHours', { type: 'INTEGER', defaultValue: 24 });
              this.app.logger.info('online-booking: added onlineBookingSettings.changeCutoffHours');
            }
          } catch (error) {
            this.app.logger.warn('online-booking: could not add changeCutoffHours (24 hours is used)', { error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
      const settings = this.db.getRepository('onlineBookingSettings');
      if (settings && !(await settings.findOne({}))) await settings.create({ values: {} });
    });
  }

  private registerPublicResource() {
    const headers = (ctx: any) => {
      ctx.set('Cache-Control', 'no-store, max-age=0');
      ctx.set('Referrer-Policy', 'no-referrer');
      ctx.set('X-Robots-Tag', 'noindex, nofollow');
    };
    const limit = (limiter: FixedWindowLimiter, key: string, ctx: any) => {
      const verdict = limiter.hit(key);
      if (!verdict.allowed) {
        ctx.set('Retry-After', String(verdict.retryAfterSeconds));
        throw new BookingError('rate_limited', 'Too many requests. Please wait a few minutes and try again.', 429);
      }
    };
    const ip = (ctx: any) => String(ctx.request.ip || 'unknown');
    const values = (ctx: any) => ctx.action.params.values || {};
    const run = (limiter: LimiterKey, handler: (ctx: any) => Promise<any>) => async (ctx: any, next: any) => {
      headers(ctx);
      try {
        limit(this.limiters[limiter], ip(ctx), ctx);
        ctx.body = await handler(ctx);
      } catch (error: any) {
        const known = error instanceof BookingError
          ? error
          : error?.name === 'AvailabilityError'
            ? new BookingError('unavailable', error.message, 409)
            : null;
        if (!known) {
          // Never log request bodies: they hold personal details.
          this.app.logger.error('online-booking: request failed', { action: ctx.action?.actionName, error: error instanceof Error ? error.message : 'unknown error' });
        }
        const e = known || new BookingError('server', 'Something went wrong. Please try again, or call us to book.', 500);
        ctx.status = e.status;
        ctx.body = { error: { code: e.code, message: e.message, fields: e.fields || null } };
      }
      await next();
    };
    const session = (ctx: any) => ctx.get(SESSION_HEADER) || undefined;

    this.app.resourceManager.define({
      name: PUBLIC_RESOURCE,
      actions: {
        catalog: run('catalog', (ctx) => this.booking.catalog(session(ctx))),
        options: run('read', (ctx) => this.booking.options({ serviceIds: values(ctx).serviceIds, sessionToken: session(ctx) })),
        dates: run('read', (ctx) => this.booking.dates({ ...pick(values(ctx), ['serviceIds', 'technicianId', 'month']), sessionToken: session(ctx) })),
        slots: run('read', (ctx) => this.booking.slots({ ...pick(values(ctx), ['serviceIds', 'technicianId', 'date']), sessionToken: session(ctx) })),
        sendCode: run('sendCodeIp', async (ctx) => {
          const email = String(values(ctx).email || '').trim().toLowerCase();
          limit(this.limiters.sendCodeEmail, `email:${email}`, ctx);
          return this.booking.sendCode(email);
        }),
        verifyCode: run('verify', (ctx) => this.booking.verifyCode(values(ctx).email, values(ctx).code)),
        book: run('book', (ctx) => this.booking.book({ ...values(ctx), sessionToken: session(ctx) })),
        manage: run('manage', (ctx) => this.booking.manage(ctx.get(TOKEN_HEADER))),
        cancel: run('change', (ctx) => this.booking.cancel(ctx.get(TOKEN_HEADER), values(ctx).reason)),
        rescheduleOptions: run('manage', (ctx) => this.booking.rescheduleOptions(ctx.get(TOKEN_HEADER), pick(values(ctx), ['month', 'date']))),
        reschedule: run('change', (ctx) => this.booking.reschedule(ctx.get(TOKEN_HEADER), values(ctx).startTime)),
        paymentStatus: run('manage', (ctx) => this.booking.paymentStatus(ctx.get(TOKEN_HEADER))),
        retryPayment: run('change', (ctx) => this.booking.retryPayment(ctx.get(TOKEN_HEADER))),
        payAtStudio: run('change', (ctx) => this.booking.payAtStudio(ctx.get(TOKEN_HEADER))),
        requestManageLink: run('lookupIp', async (ctx) => {
          const ref = normalizeReference(values(ctx).reference);
          if (ref) limit(this.limiters.lookupRef, `ref:${ref}`, ctx);
          return this.booking.requestManageLink(pick(values(ctx), ['reference', 'contact']));
        }),
      },
    });
    this.app.acl.allow(PUBLIC_RESOURCE, PUBLIC_ACTIONS, 'public');
  }

  /**
   * Role data strategies ("all actions on all collections") would otherwise open the booking tables to every
   * role. Only root and Admin may read them (list/get); nobody writes them through the API.
   */
  private registerGuard() {
    // The admin role's permissions are managed per collection (scripts/rbac); these tables are opened to Admin
    // here instead, limited to the actions below by the guard.
    const isAdmin = (ctx: any) => {
      const roles: string[] = ctx.state?.currentRoles?.length ? ctx.state.currentRoles : [ctx.state?.currentRole].filter(Boolean);
      return roles.some((r) => r === 'root' || r === 'admin');
    };
    for (const name of BOOKING_TABLES) this.app.acl.allow(name, ADMIN_EDITABLE[name] || ['list', 'get'], isAdmin as any);
    this.app.acl.use(
      async (ctx: any, next: () => Promise<any>) => {
        const resource = ctx.permission?.resourceName;
        if (resource && BOOKING_TABLES.includes(resource)) {
          const roles: string[] = ctx.state.currentRoles?.length ? ctx.state.currentRoles : [ctx.state.currentRole || 'anonymous'];
          const allowedActions = ADMIN_EDITABLE[resource] || ['list', 'get'];
          if (!allowedActions.includes(ctx.permission?.actionName) || !roles.some((r) => r === 'root' || r === 'admin')) ctx.throw(403, 'No permissions');
          ctx.action.mergeParams({ except: ['manageTokenHash', 'pendingManageToken', 'idempotencyKey', 'codeHash', 'sessionHash', 'emailHash'] });
        }
        await next();
      },
      { tag: 'online-booking-guard', before: 'allow-manager' },
    );
  }
}

function pick(source: any, keys: string[]) {
  const out: any = {};
  for (const key of keys) if (source && Object.prototype.hasOwnProperty.call(source, key)) out[key] = source[key];
  return out;
}

export default PluginWelcomePageServer;
