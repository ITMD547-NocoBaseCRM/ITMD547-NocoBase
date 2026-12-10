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
  }
}

export default PluginCrmClientV2;
