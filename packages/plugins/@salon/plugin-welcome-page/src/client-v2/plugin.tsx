import { Plugin } from '@nocobase/client-v2';

/**
 * Modern client. NocoBase registers a route named `root` at `/` that redirects to `/admin` or
 * `/signin`. `router.add()` with the same name replaces that entry, so the welcome page takes over
 * `/` and NocoBase's redirect comes back as soon as this plugin is disabled.
 *
 * The public booking pages are registered here too. In this app's `legacy-default` entry mode this client serves
 * `/v/` (so `/v/booking`); it would serve `/booking` if the entry mode is switched to `modern-default`.
 */
export class PluginWelcomePageClientV2 extends Plugin {
  async load() {
    this.router.add('root', {
      path: '/',
      // Public: NocoBase's 401 handling must not bounce visitors of the welcome page to /signin.
      skipAuthCheck: true,
      componentLoader: () => import('./pages/WelcomeRouteV2'),
    });
    this.router.add('online-booking', {
      path: '/booking',
      skipAuthCheck: true,
      componentLoader: () => import('./pages/BookingRouteV2'),
    } as any);
    this.router.add('online-booking-paid', {
      // Return page after Stripe Checkout (public; reads the booking with the token kept in this tab).
      path: '/booking/paid',
      skipAuthCheck: true,
      componentLoader: () => import('./pages/PaidRouteV2'),
    } as any);
    this.router.add('online-booking-manage', {
      path: '/booking/manage',
      skipAuthCheck: true,
      componentLoader: () => import('./pages/ManageBookingRouteV2'),
    } as any);
  }
}

export default PluginWelcomePageClientV2;
