import { defineCollection } from '@nocobase/database';

/** Studio locations. approvedIps: public IPv4 / IPv6 addresses or CIDR ranges the studio's internet connection uses. */
export default defineCollection({
  name: 'attendanceLocations',
  title: 'Attendance locations',
  filterTargetKey: 'id',
  fields: [
    { type: 'string', name: 'name', allowNull: false },
    { type: 'string', name: 'address' },
    { type: 'string', name: 'timeZone' },
    { type: 'boolean', name: 'isActive', defaultValue: true },
    // [{ value: '203.0.113.7', label: 'Studio fibre', addedAt, addedBy }]
    { type: 'json', name: 'approvedIps', defaultValue: [] },
  ],
});
