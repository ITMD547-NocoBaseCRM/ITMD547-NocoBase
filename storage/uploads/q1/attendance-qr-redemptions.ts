import { defineCollection } from '@nocobase/database';

/**
 * One row per employee per QR token. Several employees may scan the same code; the same employee can use a code only
 * once (redemptionKey = "<tokenId>:<staffId>", UNIQUE), written in the same transaction as the attendance change.
 */
export default defineCollection({
  name: 'attendanceQrRedemptions',
  title: 'Attendance QR redemptions',
  filterTargetKey: 'id',
  fields: [
    { type: 'string', name: 'redemptionKey', unique: true, allowNull: false },
    { type: 'bigInt', name: 'qrTokenId', index: true },
    { type: 'bigInt', name: 'staffId', index: true },
    { type: 'bigInt', name: 'attendanceId' },
    { type: 'string', name: 'action' },
    { type: 'date', name: 'redeemedAt' },
  ],
});
