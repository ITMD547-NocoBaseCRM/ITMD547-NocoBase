import { defineCollection } from '@nocobase/database';

/**
 * Registered attendance kiosks (the studio tablet that shows the rotating QR code). Only SHA-256 hashes of the kiosk
 * credential and of the one-time enrollment code are stored; neither hash ever leaves the server.
 */
export default defineCollection({
  name: 'attendanceKiosks',
  title: 'Attendance kiosks',
  filterTargetKey: 'id',
  fields: [
    { type: 'string', name: 'name', allowNull: false },
    { type: 'bigInt', name: 'locationId', index: true },
    // pending (waiting for enrollment) | active | disabled | revoked
    { type: 'string', name: 'status', defaultValue: 'pending' },
    { type: 'string', name: 'credentialHash', unique: true },
    { type: 'string', name: 'enrollmentCodeHash', unique: true },
    { type: 'date', name: 'enrollmentExpiresAt' },
    { type: 'date', name: 'registeredAt' },
    { type: 'bigInt', name: 'registeredById' },
    { type: 'date', name: 'lastSeenAt' },
    { type: 'string', name: 'lastSeenIpMasked' },
    { type: 'date', name: 'revokedAt' },
    { type: 'bigInt', name: 'revokedById' },
    { type: 'date', name: 'unavailableNotifiedAt' },
  ],
});
