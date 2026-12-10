import { useAPIClient } from '@nocobase/client';
import React from 'react';
import { BookingPage } from '../client-v2/booking/BookingPage';

export default function BookingRouteV1() {
  const api: any = useAPIClient();
  return <BookingPage apiBase={api?.axios?.defaults?.baseURL || (window as any).__nocobase_api_base_url__ || '/api/'} />;
}
