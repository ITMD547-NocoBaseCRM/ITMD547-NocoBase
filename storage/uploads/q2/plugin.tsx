import { Plugin } from '@nocobase/client';
import { installAttendanceGlobals } from './attendance/scanner';

/**
 * Legacy client (this app runs in legacy-default entry mode, so /admin and public root routes are served here; the
 * CRM's other UI lives in client-v2).
 * - `/attendance-kiosk`: the public attendance kiosk (authenticated by its own kiosk cookie, not a user session).
 * - `window.__bwAttendance.openQrScanner`: the camera QR scanner used by the My Attendance block.
 */
export class PluginCrmClient extends Plugin {
  async load() {
    installAttendanceGlobals();
    this.app.router.add('attendance-kiosk', {
      path: '/attendance-kiosk',
      skipAuthCheck: true,
      componentLoader: () => import('./attendance/KioskRouteV1'),
    } as any);
  }
}

export default PluginCrmClient;
