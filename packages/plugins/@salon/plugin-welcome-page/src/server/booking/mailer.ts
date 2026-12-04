import PluginNotificationManagerServer from '@nocobase/plugin-notification-manager';
import type { Application } from '@nocobase/server';

/**
 * Sends booking emails (confirmation, verification code) through the salon's configured NocoBase Email
 * notification channel, using the channel's own mail transport directly (as the review emails do), so the
 * management-link token and one-time codes are never written to notification send logs.
 *
 * Channel: BOOKING_EMAIL_CHANNEL (name or title) if set, otherwise the first channel of type `email`.
 */
export class BookingMailer {
  constructor(private readonly app: Application) {}

  private get notification(): any {
    return this.app.pm.get(PluginNotificationManagerServer as any) as any;
  }

  private async channel() {
    const wanted = (process.env.BOOKING_EMAIL_CHANNEL || '').trim();
    const repo = this.app.db.getRepository('notificationChannels');
    if (!repo) return null;
    const rows = await repo.find({ filter: { notificationType: 'email' }, sort: ['createdAt'] });
    const row = wanted ? rows.find((r: any) => r.get('name') === wanted || r.get('title') === wanted) : rows[0];
    if (!row) return null;
    const channel = this.notification?.getChannel ? await this.notification.getChannel(row.get('name')) : null;
    return channel || row.toJSON();
  }

  async send(message: { to: string; subject: string; text: string; html: string; messageId: string; entityRef: string; attachments?: any[] }) {
    const channel: any = await this.channel();
    if (!channel) throw new Error('No Email notification channel is configured (Settings > Notification manager > Channels).');
    const { host, account, password, from } = channel.options || {};
    if (!host || !account || !password) throw new Error(`Email channel "${channel.title || channel.name}" is missing SMTP host, account or password.`);
    const Channel = this.notification?.channelTypes?.get?.('email')?.Channel;
    if (!Channel) throw new Error('The Email notification channel plugin (@nocobase/plugin-notification-email) is not enabled.');
    const instance: any = new Channel(this.app);
    if (typeof instance.getTransporter !== 'function') throw new Error('The installed Email channel does not expose its mail transport.');
    const transporter = instance.getTransporter(channel);
    let timer: any;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('The SMTP server did not answer within 60 seconds.')), 60000);
    });
    try {
      await Promise.race([
        transporter.sendMail({
          from: from || account,
          to: message.to,
          subject: message.subject,
          text: message.text,
          html: message.html,
          messageId: message.messageId,
          headers: { 'X-Entity-Ref-ID': message.entityRef, 'Auto-Submitted': 'auto-generated' },
          attachments: message.attachments,
        }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
