import { defineCollection } from '@nocobase/database';

/**
 * Verification log: every on-site verification attempt (success or failure) and every kiosk / network / settings
 * change. Never holds raw QR tokens, kiosk credentials, enrollment codes or session tokens; IPs are masked.
 */
export default defineCollection({
  name: 'attendanceVerificationLogs',
  title: 'Attendance verification log',
  filterTargetKey: 'id',
  fields: [
    // attempt | kiosk | network | settings
    { type: 'string', name: 'category', defaultValue: 'attempt', index: true },
    // clock_in | clock_out | break_start | break_end | kiosk_enrolled | kiosk_revoked | ip_added | ...
    { type: 'string', name: 'action' },
    // success | failure
    { type: 'string', name: 'outcome', index: true },
    // qr_expired | qr_invalid | qr_used | qr_missing | network | kiosk_unavailable | ...
    { type: 'string', name: 'reason' },
    { type: 'bigInt', name: 'staffId', index: true },
    { type: 'bigInt', name: 'userId' },
    { type: 'string', name: 'actorLabel' },
    { type: 'bigInt', name: 'kioskId' },
    { type: 'bigInt', name: 'locationId' },
    { type: 'bigInt', name: 'qrTokenId' },
    { type: 'bigInt', name: 'attendanceId' },
    { type: 'string', name: 'ipMasked' },
    { type: 'boolean', name: 'networkApproved' },
    { type: 'json', name: 'details' },
  ],
});
