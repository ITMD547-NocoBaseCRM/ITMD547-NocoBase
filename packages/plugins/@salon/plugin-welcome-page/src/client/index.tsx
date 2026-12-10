import { Plugin } from '@nocobase/client';

/**
 * Legacy client. This app runs in `legacy-default` entry mode, so `/`, `/signin`, `/admin` and the public
 * `/booking` pages are served by this client.
 * - `root` (`/`): the welcome page. `router.add()` with the existing name replaces NocoBase's root redirect;
 *   disabling the plugin restores it.
 * - `online-booking` (`/booking`) and `online-booking-manage` (`/booking/manage`): the public booking pages.
 * All are public: NocoBase's 401 handling must not bounce visitors to /signin.
 */
export class PluginWelcomePageClient extends Plugin {
  async load() {
    this.app.router.add('root', {
      path: '/',
      skipAuthCheck: true,
      componentLoader: () => import('./WelcomeRouteV1'),
    });
    this.app.router.add('online-booking', {
      path: '/booking',
      skipAuthCheck: true,
      componentLoader: () => import('./BookingRouteV1'),
    } as any);
    this.app.router.add('online-booking-paid', {
      // Return page after Stripe Checkout (public; reads the booking with the token kept in this tab).
      path: '/booking/paid',
      skipAuthCheck: true,
      componentLoader: () => import('./PaidRouteV1'),
    } as any);
    this.app.router.add('online-booking-manage', {
      path: '/booking/manage',
      skipAuthCheck: true,
      componentLoader: () => import('./ManageBookingRouteV1'),
    } as any);
  }
}

export default PluginWelcomePageClient;
