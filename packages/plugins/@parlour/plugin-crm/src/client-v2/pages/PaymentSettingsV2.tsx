import { useApp } from '@nocobase/client-v2';
import React from 'react';
import { PaymentSettingsPage } from '../shared/PaymentSettingsPage';

/** Settings → Payment Settings (/v client). */
export default function PaymentSettingsV2() {
  const app = useApp();
  return <PaymentSettingsPage api={app.apiClient as any} />;
}
