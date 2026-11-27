import { useAPIClient } from '@nocobase/client';
import React from 'react';
import { ManagePage } from '../client-v2/booking/ManagePage';

export default function ManageBookingRouteV1() {
  const api: any = useAPIClient();
  return <ManagePage apiBase={api?.axios?.defaults?.baseURL || (window as any).__nocobase_api_base_url__ || '/api/'} />;
}
