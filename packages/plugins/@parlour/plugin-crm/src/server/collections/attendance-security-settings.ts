import { defineCollection } from '@nocobase/database';

/**
 * On-site verification settings (one row; Admin only). Both checks start switched off: they can only be switched on
 * once an active kiosk (QR) or an approved network (network) exists, so nobody is locked out before setup.
 */
export default defineCollection({
  name: 'attendanceSecuritySettings',
  title: 'Attendance on-site verification settings',
  filterTargetKey: 'id',
  fields: [
    { type: 'boolean', name: 'qrEnabled', defaultValue: false },
    { type: 'boolean', name: 'networkEnabled', defaultValue: false },
    // How long one displayed QR code is accepted (seconds). The kiosk shows a new code before it runs out.
    { type: 'integer', name: 'qrTtlSeconds', defaultValue: 30 },
    // Which actions need on-site verification (when the matching check is switched on).
    { type: 'boolean', name: 'requireClockIn', defaultValue: true },
    { type: 'boolean', name: 'requireClockOut', defaultValue: true },
    { type: 'boolean', name: 'requireBreakStart', defaultValue: false },
    { type: 'boolean', name: 'requireBreakEnd', defaultValue: false },
    { type: 'integer', name: 'logRetentionDays', defaultValue: 90 },
    // Failed attempts by one employee within 10 minutes before Admin / Manager are alerted.
    { type: 'integer', name: 'failureAlertThreshold', defaultValue: 3 },
  ],
});
