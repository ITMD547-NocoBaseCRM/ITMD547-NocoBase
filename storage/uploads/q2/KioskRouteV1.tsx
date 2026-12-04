import { useAPIClient } from '@nocobase/client';
import React from 'react';
import { KioskPage } from './KioskPage';

export default function KioskRouteV1() {
  const api: any = useAPIClient();
  return <KioskPage apiBase={api?.axios?.defaults?.baseURL || (window as any).__nocobase_api_base_url__ || '/api/'} />;
}
