import PluginWorkflowServer from '@nocobase/plugin-workflow';
import { Plugin } from '@nocobase/server';
import {
  ACL_SNIPPET,
  INVITATIONS_SNIPPET,
  INVITATION_ACTIONS,
  ADMIN_RESOURCE,
  DELIVERIES,
  INSTRUCTION_TYPE,
  INVITATIONS,
  MODERATION_EVENTS,
  PUBLIC_RESOURCE,
  REMINDER_INSTRUCTION_TYPE,
  REMINDER_SETTINGS,
  REMINDERS,
  REVIEWS,
  TOKEN_HEADER,
} from '../constants';
import { FixedWindowLimiter } from './core/rate-limit';
import { ReviewInvitationInstruction } from './instruction';
import { ReviewReminderInstruction } from './reminder-instruction';
import { ReminderService } from './reminder-service';
import { MODERATION_FLAG, ReviewError, ReviewService, SUBMISSION_FLAG } from './service';

/** Actions each review resource accepts. Everything else (create, update, destroy, ...) is refused for everyone. */
const MANAGED_ACTIONS: Record<string, string[]> = {
  [REVIEWS]: ['list', 'get', 'export'],
  [INVITATIONS]: ['list', 'get'],
  [DELIVERIES]: ['list', 'get'],
  [MODERATION_EVENTS]: ['list', 'get'],
  [REMINDERS]: ['list', 'get'],
  [REMINDER_SETTINGS]: ['list', 'get'],
  [ADMIN_RESOURCE]: [
    'appointmentSummary', 'sendNow', 'resend', 'revoke', 'regenerate', 'manualLink', 'moderate', 'listReviews', 'scores',
    'listReminders', 'retryReminder', 'sendReminderNow', 'reminderSettings', 'updateReminderSettings',
  ],
};
const IMMUTABLE_REVIEW_FIELDS = ['appointmentId', 'customerId', 'staffId', 'invitationId', 'rating', 'comment', 'submittedAt'];
const MINUTES_15 = 15 * 60 * 1000;

export class PluginCustomerReviewsServer extends Plugin {
  private reviewService?: ReviewService;
  private reminderService?: ReminderService;
  // Per client IP. Tokens have 256 bits of entropy, so these limits are about abuse, not guessing.
  private readonly inspectLimiter = new FixedWindowLimiter(60, MINUTES_15);
  private readonly submitLimiter = new FixedWindowLimiter(20, MINUTES_15);

  get reviews(): ReviewService {
    // Resolved lazily: the database handle is assigned after plugin fields are initialized.
    if (!this.reviewService) {
      this.reviewService = new ReviewService(this.app);
      this.reviewService.reminders = new ReminderService(this.app, this.reviewService);
      this.reminderService = this.reviewService.reminders;
    }
    return this.reviewService;
  }

  get reminders(): ReminderService {
    return this.reviews.reminders as ReminderService;
  }

  async beforeLoad() {
    // Reviews are written only by the token-verified submission and changed only by moderation (status only).
    this.db.on(`${REVIEWS}.beforeCreate`, (model: any, options: any) => {
      if (!options?.transaction?.[SUBMISSION_FLAG]) throw new ReviewError('forbidden', 'Reviews can only be created by customers through a review link.', 403);
      const rating = Number(model.get('rating'));
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new ReviewError('rating', 'Rating must be an integer from 1 to 5.');
    });
    this.db.on(`${REVIEWS}.beforeUpdate`, (model: any, options: any) => {
      const changed: string[] = (model.changed() || []) as string[];
      if (changed.some((field) => IMMUTABLE_REVIEW_FIELDS.includes(field))) {
        throw new ReviewError('immutable', "A customer's rating and comment cannot be edited.", 403);
      }
      if (changed.includes('status') && !options?.transaction?.[MODERATION_FLAG]) {
        throw new ReviewError('forbidden', 'Use the moderation action to change a review status.', 403);
      }
      if (!['submitted', 'flagged'].includes(model.get('status'))) throw new ReviewError('status', 'Review status must be submitted or flagged.');
    });
    const noDelete = (what: string) => () => {
      throw new ReviewError('forbidden', `${what} are kept for audit and cannot be deleted.`, 403);
    };
    this.db.on(`${REVIEWS}.beforeDestroy`, noDelete('Customer reviews'));
    this.db.on(`${REVIEWS}.beforeBulkDestroy`, noDelete('Customer reviews'));
    this.db.on(`${MODERATION_EVENTS}.beforeUpdate`, noDelete('Moderation events'));
    this.db.on(`${MODERATION_EVENTS}.beforeDestroy`, noDelete('Moderation events'));
    this.db.on(`${MODERATION_EVENTS}.beforeBulkDestroy`, noDelete('Moderation events'));
  }

  async load() {
    this.registerPublicResource();
    this.registerStaffActions();
    this.registerAcl();
    this.registerWorkflowInstruction();

    // Deployments run `yarn start` without `nocobase upgrade`: create this plugin's missing tables on start.
    // Nothing that exists is altered, except adding the rating CHECK constraint once on PostgreSQL.
    this.app.on('beforeStart', async () => {
      for (const name of [REVIEWS, INVITATIONS, DELIVERIES, MODERATION_EVENTS, REMINDERS, REMINDER_SETTINGS]) {
        const collection = this.db.getCollection(name);
        if (collection && !(await collection.existsInDb())) {
          await collection.sync();
          this.app.logger.info(`customer-reviews: created the ${name} table`);
        }
      }
      await this.ensureRatingCheck();
      try {
        await this.reminders.ensureSettingsRow();
        await this.reminders.ensureInAppChannel();
      } catch (error) {
        this.app.logger.warn('customer-reviews: reminder setup incomplete', { error: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  async install() {
    await this.ensureRatingCheck();
  }

  /** Database-level guard for the rating range (PostgreSQL). Other dialects rely on the model validation. */
  private async ensureRatingCheck() {
    if (!this.db.isPostgresCompatibleDialect()) return;
    const collection = this.db.getCollection(REVIEWS);
    if (!collection || !(await collection.existsInDb())) return;
    const table = collection.quotedTableName();
    try {
      await this.db.sequelize.query(
        `DO $$ BEGIN
           IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'customer_reviews_rating_range') THEN
             ALTER TABLE ${table} ADD CONSTRAINT customer_reviews_rating_range CHECK (rating BETWEEN 1 AND 5);
           END IF;
         END $$;`,
      );
    } catch (error) {
      this.app.logger.warn('customer-reviews: could not add the rating CHECK constraint', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  // ------------------------------------------------------------------ public review page API

  private registerPublicResource() {
    const noStore = (ctx: any) => {
      ctx.set('Cache-Control', 'no-store, max-age=0');
      ctx.set('Pragma', 'no-cache');
      ctx.set('Referrer-Policy', 'no-referrer');
      ctx.set('X-Robots-Tag', 'noindex, nofollow');
    };
    const limit = (limiter: FixedWindowLimiter, ctx: any) => {
      const verdict = limiter.hit(String(ctx.request.ip || 'unknown'));
      if (!verdict.allowed) {
        ctx.set('Retry-After', String(verdict.retryAfterSeconds));
        ctx.throw(429, 'Too many requests. Please wait a few minutes and try again.');
      }
    };
    this.app.resourceManager.define({
      name: PUBLIC_RESOURCE,
      actions: {
        inspect: async (ctx: any, next: any) => {
          noStore(ctx);
          limit(this.inspectLimiter, ctx);
          ctx.body = await this.reviews.inspect(ctx.get(TOKEN_HEADER));
          await next();
        },
        submit: async (ctx: any, next: any) => {
          noStore(ctx);
          limit(this.submitLimiter, ctx);
          const values = ctx.action.params.values || {};
          // Only the rating and comment are read from the request. Any ids sent along are ignored.
          ctx.body = await this.reviews.submit(ctx.get(TOKEN_HEADER), { rating: values.rating, comment: values.comment });
          await next();
        },
      },
    });
  }

  // ------------------------------------------------------------------ staff actions

  private registerStaffActions() {
    const run = (operation: (ctx: any) => Promise<any>) => async (ctx: any, next: any) => {
      try {
        ctx.body = await operation(ctx);
      } catch (error) {
        if (error instanceof ReviewError) ctx.throw(error.status, error.message);
        throw error;
      }
      await next();
    };
    const userId = (ctx: any) => ctx.state?.currentUser?.id ?? null;
    const values = (ctx: any) => ctx.action.params.values || {};
    const param = (ctx: any, key: string) => values(ctx)[key] ?? ctx.action.params[key] ?? ctx.action.params.filterByTk;
    const rolesOf = (ctx: any): string[] => (ctx.state.currentRoles?.length ? ctx.state.currentRoles : [ctx.state.currentRole].filter(Boolean));
    // Review managers (Admin, Manager): the roles that may moderate.
    const fullAccess = (ctx: any) => rolesOf(ctx).includes('root') || rolesOf(ctx).some((name) => (this.app.acl as any).getRole(name)?.snippetAllowed(`${ADMIN_RESOURCE}:moderate`) === true);
    const isAdmin = (ctx: any) => rolesOf(ctx).some((name) => name === 'root' || name === 'admin');

    this.app.resourceManager.define({
      name: ADMIN_RESOURCE,
      actions: {
        appointmentSummary: run((ctx) => this.reviews.appointmentSummary(param(ctx, 'appointmentId'))),
        sendNow: run((ctx) => this.reviews.sendNow(param(ctx, 'appointmentId'), userId(ctx))),
        resend: run((ctx) => this.reviews.resendDelivery(String(param(ctx, 'deliveryId')), { userId: userId(ctx), trigger: 'resend', allowSent: true })),
        revoke: run((ctx) => this.reviews.revokeInvitation(param(ctx, 'invitationId'), userId(ctx), values(ctx).reason)),
        regenerate: run((ctx) => this.reviews.regenerateInvitation(param(ctx, 'invitationId'), userId(ctx))),
        manualLink: run(async (ctx) => {
          ctx.set('Cache-Control', 'no-store, max-age=0');
          return this.reviews.createManualLink(values(ctx).appointmentId, values(ctx).staffId, userId(ctx));
        }),
        listReviews: run((ctx) => this.reviews.listReviews({ ...ctx.action.params, ...values(ctx) })),
        moderate: run((ctx) => this.reviews.moderate(param(ctx, 'reviewId'), String(values(ctx).action || ''), values(ctx).reason, userId(ctx))),
        // ---- reminders (Admin/Manager through pm.customer-reviews; Receptionist list + retry when allowed)
        listReminders: run((ctx) => this.reminders.list({ ...ctx.action.params, ...values(ctx) })),
        retryReminder: run(async (ctx) => {
          if (!fullAccess(ctx)) {
            const settings = await this.reminders.settings();
            if (!settings.receptionistCanRetry) ctx.throw(403, 'Retrying reminders is not enabled for your role. Ask an administrator.');
          }
          return this.reminders.retry(param(ctx, 'reminderId'), userId(ctx));
        }),
        sendReminderNow: run(async (ctx) => {
          if (!fullAccess(ctx)) ctx.throw(403, 'No permissions');
          return this.reminders.sendNext(param(ctx, 'invitationId'), userId(ctx));
        }),
        reminderSettings: run(async (ctx) => {
          const settings = await this.reminders.settings();
          // What the current role may do on the page (the actions enforce the same rules themselves).
          return { ...settings, canEdit: isAdmin(ctx), canSendNow: fullAccess(ctx), canRetry: fullAccess(ctx) || settings.receptionistCanRetry };
        }),
        updateReminderSettings: run(async (ctx) => {
          if (!isAdmin(ctx)) ctx.throw(403, 'Only an administrator can change reminder settings.');
          return this.reminders.updateSettings(values(ctx), userId(ctx));
        }),
        scores: run(async (ctx) => {
          // Managers (anyone who may moderate reviews) see every technician. A technician sees only their own
          // scores: the staff record is looked up from the signed-in user on the server, whatever staffId was sent.
          // Everyone else (Receptionist, Member, ...) is refused.
          const roles: string[] = ctx.state.currentRoles?.length ? ctx.state.currentRoles : [ctx.state.currentRole].filter(Boolean);
          const acl: any = this.app.acl;
          const v = { ...ctx.action.params, ...values(ctx) };
          const full = roles.includes('root') || roles.some((name) => acl.getRole(name)?.snippetAllowed(`${ADMIN_RESOURCE}:moderate`) === true);
          if (full) return this.reviews.scores({ from: v.from, to: v.to, staffId: v.staffId });
          const ownAccess = roles.some((role) => role === 'staff' && !!acl.can({ role, resource: 'appointments', action: 'list' }));
          const uid = userId(ctx);
          const own = ownAccess && uid != null ? await this.db.getRepository('staff').findOne({ filter: { userId: uid }, fields: ['id'] }) : null;
          if (!own) ctx.throw(403, 'You do not have permission to view staff statistics.');
          return this.reviews.scores({ from: v.from, to: v.to, staffId: String(own.get('id')) });
        }),
      },
    });
  }

  private registerAcl() {
    this.app.acl.registerSnippet({
      name: ACL_SNIPPET,
      actions: Object.keys(MANAGED_ACTIONS).map((resource) => `${resource}:*`),
    });
    this.app.acl.registerSnippet({
      name: INVITATIONS_SNIPPET,
      actions: INVITATION_ACTIONS.map((action) => `${ADMIN_RESOURCE}:${action}`),
    });
    this.app.acl.allow(PUBLIC_RESOURCE, ['inspect', 'submit'], 'public');
    this.app.acl.allow(ADMIN_RESOURCE, 'scores', 'loggedIn');
    // Role data strategies ("all actions on all collections") would otherwise open these tables to every role.
    // This guard runs first: only root and roles granted the snippet get in, and only for the listed actions.
    this.app.acl.use(
      async (ctx: any, next: () => Promise<any>) => {
        const resource = ctx.permission?.resourceName;
        const allowedActions = resource ? MANAGED_ACTIONS[resource] : undefined;
        if (allowedActions) {
          const action = ctx.permission?.actionName;
          if (!(resource === ADMIN_RESOURCE && action === 'scores')) {
            if (!allowedActions.includes(action)) ctx.throw(403, 'No permissions');
            const roles: string[] = ctx.state.currentRoles?.length ? ctx.state.currentRoles : [ctx.state.currentRole || 'anonymous'];
            const actionPath = `${resource}:${action}`;
            const allowed = roles.includes('root') || roles.some((name) => (this.app.acl as any).getRole(name)?.snippetAllowed(actionPath) === true);
            if (!allowed) ctx.throw(403, 'No permissions');
            if ((resource === INVITATIONS || resource === REMINDERS) && (action === 'list' || action === 'get')) ctx.action.mergeParams({ except: ['tokenHash'] });
          }
        }
        await next();
      },
      { tag: 'customer-reviews-guard', before: 'allow-manager' },
    );
  }

  private registerWorkflowInstruction() {
    const workflow: any = this.app.pm.get(PluginWorkflowServer as any);
    if (!workflow?.registerInstruction) {
      this.app.logger.warn('customer-reviews: the Workflow plugin is not enabled; the review node is unavailable.');
      return;
    }
    workflow.registerInstruction(INSTRUCTION_TYPE, new ReviewInvitationInstruction(workflow, () => this.reviews));
    workflow.registerInstruction(REMINDER_INSTRUCTION_TYPE, new ReviewReminderInstruction(workflow, () => this.reminders));
  }
}

export default PluginCustomerReviewsServer;
