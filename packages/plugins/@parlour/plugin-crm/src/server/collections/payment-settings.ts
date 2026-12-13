import { defineCollection } from '@nocobase/database';

/** Approved business payment policy (one row). Provider credentials are NOT stored here (environment only). */
export default defineCollection({
  name: 'paymentSettings',
  title: 'Payment settings',
  filterTargetKey: 'id',
  fields: [
    { type: 'boolean', name: 'onlinePaymentsEnabled', defaultValue: false },
    { type: 'boolean', name: 'allowPayInFull', defaultValue: true },
    { type: 'boolean', name: 'allowDeposit', defaultValue: true },
    { type: 'boolean', name: 'allowPayAtStudio', defaultValue: true },
    // none (deposit hidden until an approved amount is set) | fixed | percent
    { type: 'string', name: 'depositType', defaultValue: 'none' },
    { type: 'integer', name: 'depositFixedCents' },
    { type: 'integer', name: 'depositPercentBasisPoints' },
    { type: 'integer', name: 'depositMinCents' },
    { type: 'integer', name: 'depositMaxCents' },
    { type: 'integer', name: 'reservationMinutes', defaultValue: 30 },
    { type: 'boolean', name: 'paymentLinksEnabled', defaultValue: true },
    { type: 'boolean', name: 'cashEnabled', defaultValue: true },
    { type: 'string', name: 'currency', defaultValue: 'usd' },
    { type: 'text', name: 'policyText' },
    { type: 'bigInt', name: 'updatedByUserId' },
  ],
});
