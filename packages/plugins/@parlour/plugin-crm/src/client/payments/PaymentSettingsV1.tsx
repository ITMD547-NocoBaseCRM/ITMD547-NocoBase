import { useAPIClient } from '@nocobase/client';
import React from 'react';
import { PaymentSettingsPage } from '../../client-v2/shared/PaymentSettingsPage';

/** Settings → Payment Settings (legacy client, which serves /admin in this app). */
export default function PaymentSettingsV1() {
  const api = useAPIClient();
  return <PaymentSettingsPage api={api as any} />;
}
