import { useApp } from '@nocobase/client-v2';
import React from 'react';
import { BookingPage } from '../booking/BookingPage';

export default function BookingRouteV2() {
  const app: any = useApp();
  return <BookingPage apiBase={app?.apiClient?.axios?.defaults?.baseURL || (window as any).__nocobase_api_base_url__ || '/api/'} />;
}
