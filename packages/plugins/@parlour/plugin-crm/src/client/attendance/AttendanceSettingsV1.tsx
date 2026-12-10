import { useAPIClient } from '@nocobase/client';
import React from 'react';
import { AttendanceSettingsPage } from '../../client-v2/shared/AttendanceSettingsPage';

/** Settings → Attendance Settings (legacy client, which serves /admin in this app). */
export default function AttendanceSettingsV1() {
  const api = useAPIClient();
  return <AttendanceSettingsPage api={api as any} />;
}
