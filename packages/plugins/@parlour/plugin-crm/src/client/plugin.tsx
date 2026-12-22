import { Plugin } from '@nocobase/client';
import { installAttendanceGlobals } from './attendance/scanner';

/**
 * Legacy client (this app runs in legacy-default entry mode, so /admin and public root routes are served here; the
 * CRM's other UI lives in client-v2).
 * - `/attendance-kiosk`: the public attendance kiosk (authenticated by its own kiosk cookie, not a user session).
 * - `window.__bwAttendance.openQrScanner`: the camera QR scanner used by the My Attendance block.
 * - Settings → Attendance Settings (`pm.attendance-settings`): on-site verification. Admin edits, Manager views
 *   (Manager's `pm.*` snippet allows it; the attendanceSecurity API enforces Admin-only changes either way).
 */
export class PluginCrmClient extends Plugin {
  async load() {
    installAttendanceGlobals();
    this.app.pluginSettingsManager.add('attendance-settings', {
      title: 'Attendance Settings',
      icon: 'SafetyCertificateOutlined',
      aclSnippet: 'pm.attendance-settings',
      componentLoader: () => import('./attendance/AttendanceSettingsV1'),
    });
    // Settings → Payment Settings (`pm.payment-settings`): Admin and Manager (Manager's `pm.*` allows it; the
    // paymentAdmin API checks the role on the server).
    this.app.pluginSettingsManager.add('payment-settings', {
      title: 'Payment Settings',
      icon: 'CreditCardOutlined',
      aclSnippet: 'pm.payment-settings',
      componentLoader: () => import('./payments/PaymentSettingsV1'),
    });
    this.app.router.add('attendance-kiosk', {
      path: '/attendance-kiosk',
      skipAuthCheck: true,
      componentLoader: () => import('./attendance/KioskRouteV1'),
    } as any);
  }
}

export default PluginCrmClient;
