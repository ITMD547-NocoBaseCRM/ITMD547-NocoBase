import { Instruction } from '@nocobase/plugin-workflow/client';
import { REMINDER_INSTRUCTION_TYPE } from '../constants';

/**
 * Workflow editor entry for the "Send due review reminders" node. No settings: the schedule, limits and
 * notification options are the reminder settings on the Customer Reviews page (Admins).
 */
export class ReviewReminderInstruction extends Instruction {
  title = 'Send due review reminders';
  type = REMINDER_INSTRUCTION_TYPE;
  group = 'extended';
  description =
    'Sends the review reminders that are due (first after 48 hours, final after 5 days, from the first successful invitation email). ' +
    'Re-checks every stop condition before sending. Tokens never appear in the execution history.';
  fieldset = {};
  FieldsetLoader = () => import('./ReviewReminderInstructionFieldset');
}

export default ReviewReminderInstruction;
