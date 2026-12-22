import type { Application } from '@nocobase/server';

/**
 * Payment schema (idempotent, run on every start; never drops or rewrites anything).
 * - New plugin tables (collections/payment-*.ts) are created when missing, plus the settings row.
 * - The existing UI collection `payments` gets the provider fields it lacks, added through NocoBase's own field
 *   repository so they appear in the collection manager; existing fields and values are left as they are.
 * - `appointments.paymentStatus`: the appointment's overall payment state (financial: hidden from Staff).
 * - Partial unique indexes stop the same Stripe payment or refund from being recorded twice.
 */

export const PAYMENT_TABLES = ['paymentSettings', 'paymentAttempts', 'paymentRefunds', 'paymentWebhookEvents', 'paymentAuditEvents', 'packagePurchases', 'packageCreditUses', 'paymentDisputes', 'paymentPayouts', 'paymentPayoutLines'];

const str = (name: string, title: string) => ({ name, type: 'string', interface: 'input', uiSchema: { type: 'string', title, 'x-component': 'Input' } });
const PAYMENT_FIELDS: any[] = [
  { name: 'currency', type: 'string', interface: 'input', defaultValue: 'usd', uiSchema: { type: 'string', title: 'Currency', 'x-component': 'Input' } },
  {
    name: 'paymentProvider', type: 'string', interface: 'select',
    uiSchema: { type: 'string', title: 'Provider', 'x-component': 'Select', enum: [{ value: 'manual', label: 'Recorded manually' }, { value: 'stripe', label: 'Stripe' }] },
  },
  str('providerCheckoutId', 'Stripe Checkout Session'),
  str('providerPaymentIntentId', 'Stripe PaymentIntent'),
  str('providerChargeId', 'Stripe charge'),
  str('providerRefundId', 'Stripe refund'),
  { name: 'processingFee', type: 'double', interface: 'number', uiSchema: { type: 'number', title: 'Processing fee', 'x-component': 'InputNumber', 'x-component-props': { precision: 2 } } },
  { name: 'receiptUrl', type: 'string', interface: 'url', uiSchema: { type: 'string', title: 'Receipt', 'x-component': 'Input.URL' } },
  str('cardBrand', 'Card brand'),
  str('cardLast4', 'Card last 4'),
  { name: 'paymentAttemptId', type: 'bigInt', interface: 'integer', uiSchema: { type: 'number', title: 'Payment attempt', 'x-component': 'InputNumber' } },
  { name: 'refundOfPaymentId', type: 'bigInt', interface: 'integer', uiSchema: { type: 'number', title: 'Refund of payment', 'x-component': 'InputNumber' } },
  str('idempotencyKey', 'Submission key'),
  { name: 'packagePurchaseId', type: 'bigInt', interface: 'integer', uiSchema: { type: 'number', title: 'Package purchase', 'x-component': 'InputNumber' } },
];
const APPOINTMENT_FIELDS: any[] = [
  {
    name: 'paymentStatus', type: 'string', interface: 'select',
    uiSchema: {
      type: 'string', title: 'Payment status', 'x-component': 'Select',
      enum: [
        { value: 'not_required', label: 'Nothing to pay' }, { value: 'unpaid', label: 'Unpaid' }, { value: 'pending', label: 'Payment pending', color: 'gold' },
        { value: 'partially_paid', label: 'Partially paid', color: 'orange' }, { value: 'paid', label: 'Paid', color: 'green' },
        { value: 'partially_refunded', label: 'Partially refunded', color: 'purple' }, { value: 'refunded', label: 'Refunded', color: 'purple' },
      ],
    },
  },
];
// Memberships on Stripe Billing (memberships.ts). Manual memberships keep billingMode 'manual'.
const CUSTOMER_MEMBERSHIP_FIELDS: any[] = [
  {
    name: 'billingMode', type: 'string', interface: 'select', defaultValue: 'manual',
    uiSchema: { type: 'string', title: 'Billing', 'x-component': 'Select', enum: [{ value: 'manual', label: 'Paid at the desk' }, { value: 'stripe', label: 'Automatic (Stripe)', color: 'blue' }] },
  },
  str('providerSubscriptionId', 'Stripe subscription'),
  str('providerCustomerId', 'Stripe customer'),
  str('billingStatus', 'Stripe billing status'),
  { name: 'currentPeriodEnd', type: 'date', interface: 'datetime', uiSchema: { type: 'string', title: 'Paid until', 'x-component': 'DatePicker', 'x-component-props': { showTime: true } } },
  { name: 'cancelAtPeriodEnd', type: 'boolean', interface: 'checkbox', defaultValue: false, uiSchema: { type: 'boolean', title: 'Ends at period end', 'x-component': 'Checkbox' } },
  { name: 'lastPaymentFailedAt', type: 'date', interface: 'datetime', uiSchema: { type: 'string', title: 'Last failed payment', 'x-component': 'DatePicker', 'x-component-props': { showTime: true } } },
  // Customer portal link from the desk: only a SHA-256 hash of the token is stored.
  str('portalTokenHash', 'Portal link (hash)'),
  { name: 'portalTokenExpiresAt', type: 'date', interface: 'datetime', uiSchema: { type: 'string', title: 'Portal link valid until', 'x-component': 'DatePicker', 'x-component-props': { showTime: true } } },
];
// Package setup (packages.ts), on the existing package services.
const PACKAGE_SERVICE_FIELDS: any[] = [
  { name: 'packageCreditServiceIds', type: 'json', interface: 'json', defaultValue: null, uiSchema: { type: 'array', title: 'Credits are for (services)', 'x-component': 'Input.JSON' } },
  { name: 'packageValidityMonths', type: 'integer', interface: 'integer', uiSchema: { type: 'number', title: 'Valid for (months)', 'x-component': 'InputNumber' } },
];
const MEMBERSHIP_PLAN_FIELDS: any[] = [str('providerProductId', 'Stripe product'), str('providerPriceId', 'Stripe price')];

// New options on existing select fields (existing options are kept as they are).
const ENUM_ADDITIONS: Record<string, Record<string, any[]>> = {
  payments: {
    paymentMethod: [{ value: 'onlineCard', label: 'Online card (Stripe)' }],
    paymentType: [{ value: 'package', label: 'Package' }, { value: 'dispute', label: 'Dispute (lost)' }],
  },
};

async function addMissingFields(app: Application, collectionName: string, defs: any[]) {
  const db: any = app.db;
  const repo = db.getRepository('fields');
  const existing = new Set((await repo.find({ filter: { collectionName }, fields: ['name'] })).map((f: any) => f.get('name')));
  for (const def of defs) {
    if (existing.has(def.name)) continue;
    await repo.create({ values: { ...def, collectionName }, context: {} });
    app.logger.info(`payments: added field ${collectionName}.${def.name}`);
  }
  // Make sure each column exists (the field repository normally adds it; this covers older setups).
  const collection = db.getCollection(collectionName);
  if (!collection) return;
  const table = await db.sequelize.getQueryInterface().describeTable(collection.getTableNameWithSchema());
  for (const def of defs) {
    const field = collection.getField(def.name);
    const column = field?.columnName?.() || def.name;
    if (!table[column] && field) {
      await db.sequelize.getQueryInterface().addColumn(collection.getTableNameWithSchema(), column, field.toSequelize ? field.toSequelize() : { type: field.dataType });
      app.logger.info(`payments: added column ${collectionName}.${column}`);
    }
  }
}

async function addEnumOptions(app: Application) {
  const repo: any = app.db.getRepository('fields');
  for (const [collectionName, fields] of Object.entries(ENUM_ADDITIONS)) {
    for (const [name, options] of Object.entries(fields)) {
      const field = await repo.findOne({ filter: { collectionName, name } });
      if (!field) continue;
      const uiSchema = field.get('uiSchema') || field.get('options')?.uiSchema || {};
      const current: any[] = Array.isArray(uiSchema.enum) ? uiSchema.enum : [];
      const missing = options.filter((o) => !current.some((c: any) => c.value === o.value));
      if (!missing.length) continue;
      await repo.update({ filter: { collectionName, name }, values: { uiSchema: { ...uiSchema, enum: [...current, ...missing] } }, context: {} });
      app.logger.info(`payments: added ${missing.map((o) => o.value).join(', ')} to ${collectionName}.${name}`);
    }
  }
}

/** Adds columns that newer versions of the payment tables define (no column is changed or dropped). */
async function addMissingColumns(app: Application, collection: any) {
  const db: any = app.db;
  const qi = db.sequelize.getQueryInterface();
  const tableName = collection.getTableNameWithSchema();
  const table = await qi.describeTable(tableName);
  for (const [name, attr] of Object.entries<any>(collection.model.rawAttributes)) {
    const column = attr.field || name;
    if (table[column]) continue;
    await qi.addColumn(tableName, column, { type: attr.type, allowNull: true, ...(attr.defaultValue !== undefined ? { defaultValue: attr.defaultValue } : {}) });
    app.logger.info(`payments: added column ${collection.name}.${column}`);
  }
}

export async function ensurePaymentSchema(app: Application) {
  const db: any = app.db;
  for (const name of PAYMENT_TABLES) {
    const collection = db.getCollection(name);
    if (!collection) continue;
    if (!(await collection.existsInDb())) {
      await collection.sync();
      app.logger.info(`payments: created the ${name} table`);
    } else {
      await addMissingColumns(app, collection);
    }
  }
  const settings = db.getRepository('paymentSettings');
  if (settings && !(await settings.findOne({}))) await settings.create({ values: {} });

  if (db.getCollection('payments')) {
    await addMissingFields(app, 'payments', PAYMENT_FIELDS);
    await addEnumOptions(app);
    const t = db.getCollection('payments').quotedTableName();
    // The same Stripe payment / refund can only be recorded once; cash submissions are deduplicated by their key.
    await db.sequelize.query(`CREATE UNIQUE INDEX IF NOT EXISTS payments_provider_pi_uq ON ${t} ("providerPaymentIntentId") WHERE "providerPaymentIntentId" IS NOT NULL AND status = 'paid'`);
    await db.sequelize.query(`CREATE UNIQUE INDEX IF NOT EXISTS payments_provider_refund_uq ON ${t} ("providerRefundId") WHERE "providerRefundId" IS NOT NULL`);
    await db.sequelize.query(`CREATE UNIQUE INDEX IF NOT EXISTS payments_idempotency_uq ON ${t} ("idempotencyKey") WHERE "idempotencyKey" IS NOT NULL`);
    // A lost dispute is recorded once.
    await db.sequelize.query(`CREATE UNIQUE INDEX IF NOT EXISTS payments_dispute_uq ON ${t} ("transactionReference") WHERE "paymentType" = 'dispute'`);
  } else {
    app.logger.warn('payments: the payments collection was not found; payment recording is unavailable.');
  }
  if (db.getCollection('appointments')) await addMissingFields(app, 'appointments', APPOINTMENT_FIELDS);
  if (db.getCollection('customerMemberships')) {
    await addMissingFields(app, 'customerMemberships', CUSTOMER_MEMBERSHIP_FIELDS);
    const t = db.getCollection('customerMemberships').quotedTableName();
    // One CRM membership per Stripe subscription.
    try {
      await db.sequelize.query(`CREATE UNIQUE INDEX IF NOT EXISTS customer_memberships_subscription_uq ON ${t} ("providerSubscriptionId") WHERE "providerSubscriptionId" IS NOT NULL`);
    } catch (error: any) {
      // e.g. duplicates already present: the service still serialises creation, but say so.
      app.logger.warn('payments: could not create the unique index on customerMemberships.providerSubscriptionId', { error: error?.message });
    }
  }
  if (db.getCollection('memberships')) await addMissingFields(app, 'memberships', MEMBERSHIP_PLAN_FIELDS);
  if (db.getCollection('services')) await addMissingFields(app, 'services', PACKAGE_SERVICE_FIELDS);
  const uses = db.getCollection('packageCreditUses');
  if (uses) {
    try {
      // One active credit per appointment line.
      await db.sequelize.query(`CREATE UNIQUE INDEX IF NOT EXISTS package_credit_uses_line_uq ON ${uses.quotedTableName()} ("appointmentServiceId") WHERE status = 'used'`);
    } catch (error: any) {
      app.logger.warn('payments: could not create the unique index on packageCreditUses', { error: error?.message });
    }
  }
}
