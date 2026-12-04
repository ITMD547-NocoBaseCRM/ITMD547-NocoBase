import { defineCollection } from '@nocobase/database';

/** Deduplication of security notices (repeated failures, replays, kiosk revoked / unavailable, network changes). */
export default defineCollection({
  name: 'attendanceSecurityAlerts',
  title: 'Attendance security alerts',
  filterTargetKey: 'id',
  fields: [
    { type: 'string', name: 'alertKey', unique: true, allowNull: false },
    { type: 'string', name: 'kind' },
    { type: 'text', name: 'message' },
  ],
});
