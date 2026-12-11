import { defineCollection } from '@nocobase/database';

/** One package credit applied to one appointment line (packages.ts). 'returned' gives the credit back. */
export default defineCollection({
  name: 'packageCreditUses',
  title: 'Package credit uses',
  filterTargetKey: 'id',
  fields: [
    { type: 'bigInt', name: 'purchaseId', index: true },
    { type: 'bigInt', name: 'appointmentId', index: true },
    { type: 'bigInt', name: 'appointmentServiceId', index: true },
    // used | returned
    { type: 'string', name: 'status', defaultValue: 'used' },
    { type: 'date', name: 'usedAt' },
    { type: 'bigInt', name: 'usedByUserId' },
    { type: 'string', name: 'usedByLabel' },
    { type: 'date', name: 'returnedAt' },
    { type: 'string', name: 'returnReason' },
    { type: 'bigInt', name: 'returnedByUserId' },
  ],
});
