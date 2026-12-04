import { Instruction, JOB_STATUS } from '@nocobase/plugin-workflow';
import { sanitizeError } from './core/policy';
import type { ReminderService } from './reminder-service';

/**
 * Workflow node "Send due review reminders".
 *
 * Use it in a schedule-triggered workflow (scripts/apply-review-reminders.js creates "Customer reviews: send due
 * reminders", every 15 minutes). Each run schedules missing reminders and sends the ones that are due.
 *
 * Token safety: links and tokens exist only inside the service while an email is built. The job result that
 * NocoBase stores in the execution history holds counts only.
 * Idempotency: reminders are claimed one by one with a compare-and-set, so a retried or duplicated execution
 * (or two runs at once) never sends the same reminder twice.
 */
export class ReviewReminderInstruction extends Instruction {
  private readonly reminders: () => ReminderService;

  constructor(workflow: any, reminders: () => ReminderService) {
    super(workflow);
    this.reminders = reminders;
  }

  async run(node: any, _input: any, processor: any) {
    try {
      const result = await this.reminders().processDue();
      processor.logger?.info?.(`review reminders (#${node.id}): ${result.sent} sent, ${result.failed} failed, ${result.cancelled} stopped`);
      return { status: JOB_STATUS.RESOLVED, result };
    } catch (error) {
      const message = sanitizeError(error);
      processor.logger?.warn?.(`review reminders (#${node.id}) error: ${message}`);
      return { status: JOB_STATUS.ERROR, result: { status: 'error', message } };
    }
  }
}
