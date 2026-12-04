import { defineCollection } from '@nocobase/database';

/** Short-lived QR tokens shown by a kiosk. Only the SHA-256 hash of the 32-byte token is stored. */
export default defineCollection({
  name: 'attendanceQrTokens',
  title: 'Attendance QR tokens',
  filterTargetKey: 'id',
  fields: [
    { type: 'bigInt', name: 'kioskId', index: true },
    { type: 'bigInt', name: 'locationId' },
    { type: 'string', name: 'tokenHash', unique: true, allowNull: false },
    { type: 'date', name: 'issuedAt', allowNull: false },
    { type: 'date', name: 'expiresAt', allowNull: false, index: true },
    { type: 'date', name: 'revokedAt' },
  ],
});
