import { Plugin } from '@nocobase/client-v2';

export class PluginCrmClientV2 extends Plugin {
  async load() {
    this.flowEngine.registerModelLoaders({
      BeautyWithinThemeToggleActionModel: {
        extends: 'TopbarActionModel',
        loader: () => import('./models/ThemeToggleTopbarActionModel'),
      },
    });

    // Settings → Attendance Settings (/v client); same page as the legacy client's.
    this.pluginSettingsManager.addMenuItem({ key: 'attendance-settings', title: 'Attendance Settings', icon: 'SafetyCertificateOutlined', aclSnippet: 'pm.attendance-settings' });
    this.pluginSettingsManager.addPageTabItem({
      menuKey: 'attendance-settings',
      key: 'index',
      title: 'Attendance Settings',
      aclSnippet: 'pm.attendance-settings',
      componentLoader: () => import('./pages/AttendanceSettingsV2'),
    });

    // Settings → Payment Settings (/v client).
    this.pluginSettingsManager.addMenuItem({ key: 'payment-settings', title: 'Payment Settings', icon: 'CreditCardOutlined', aclSnippet: 'pm.payment-settings' });
    this.pluginSettingsManager.addPageTabItem({
      menuKey: 'payment-settings',
      key: 'index',
      title: 'Payment Settings',
      aclSnippet: 'pm.payment-settings',
      componentLoader: () => import('./pages/PaymentSettingsV2'),
    });
  }
}

export default PluginCrmClientV2;
