import { useApp } from '@nocobase/client-v2';
import React from 'react';
import { AttendanceSettingsPage } from '../shared/AttendanceSettingsPage';

/** Settings → Attendance Settings (/v client). */
export default function AttendanceSettingsV2() {
  const app = useApp();
  return <AttendanceSettingsPage api={app.apiClient as any} />;
}
