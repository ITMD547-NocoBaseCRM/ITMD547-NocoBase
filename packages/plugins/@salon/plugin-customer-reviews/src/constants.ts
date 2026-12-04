export const namespace = '@salon/plugin-customer-reviews';

/** Collections (snake_case, like the other compliance tables such as communication_suppressions). */
export const REVIEWS = 'customer_reviews';
export const INVITATIONS = 'customer_review_invitations';
export const DELIVERIES = 'customer_review_deliveries';
export const MODERATION_EVENTS = 'customer_review_moderation_events';
export const REMINDERS = 'customer_review_reminders';
export const REMINDER_SETTINGS = 'customer_review_reminder_settings';

/** Public, token-authenticated resource used by the customer review page. Not a collection. */
export const PUBLIC_RESOURCE = 'customerReviewLinks';

/**
 * Staff actions (appointment panel, moderation, statistics). A plain resource, not a collection: NocoBase's
 * flowSurfaces RunJS validator only allows standard CRUD actions on collection resources in JS blocks.
 */
export const ADMIN_RESOURCE = 'customerReviewAdmin';

/** ACL snippet that grants review management (admin and manager get it through `pm.*`). */
export const ACL_SNIPPET = 'pm.customer-reviews';
/** Front-desk subset: see review status and send/resend/regenerate invitations; no moderation, no revoke. */
export const INVITATIONS_SNIPPET = 'pm.customer-reviews.invitations';
export const INVITATION_ACTIONS = ['appointmentSummary', 'sendNow', 'resend', 'regenerate', 'manualLink', 'listReviews', 'listReminders', 'retryReminder', 'reminderSettings'];
/** Reminder management actions. retryReminder: Receptionist only when an Admin allows it in the reminder settings. */
export const REMINDER_ACTIONS = ['listReminders', 'retryReminder', 'sendReminderNow', 'reminderSettings', 'updateReminderSettings'];

/** Workflow node type registered by this plugin. */
export const INSTRUCTION_TYPE = 'customerReviewInvitations';
/** Workflow node type: send due review reminders (used in a schedule-triggered workflow). */
export const REMINDER_INSTRUCTION_TYPE = 'customerReviewReminders';

/**
 * The review token travels in this request header, never in the URL path or the JSON body:
 * NocoBase's request logger records the URL and the action params (body), but only a fixed
 * whitelist of headers, so a header keeps the token out of the logs.
 */
export const TOKEN_HEADER = 'x-review-token';

/** Public page route. The token is in the URL fragment (#t=...), which browsers never send to a server. */
export const REVIEW_ROUTE_PATH = '/review';
