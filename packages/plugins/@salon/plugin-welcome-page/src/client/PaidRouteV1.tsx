import { useAPIClient } from '@nocobase/client';
import React from 'react';
import { PaidPage } from '../client-v2/booking/PaidPage';

export default function PaidRouteV1() {
  const api: any = useAPIClient();
  return <PaidPage apiBase={api?.axios?.defaults?.baseURL || (window as any).__nocobase_api_base_url__ || '/api/'} />;
}
