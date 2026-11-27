import { defineCollection } from '@nocobase/database';

/**
 * Online booking settings (one row; Admin can edit it). Business hours themselves stay in System settings
 * (bwBusinessHours), shared with the CRM's appointment forms and the business-hours workflow.
 * Empty business details are simply not shown; no policy is shown unless one is written here.
 */
export default defineCollection({
  name: 'onlineBookingSettings',
  title: 'Online booking settings',
  filterTargetKey: 'id',
  fields: [
    { type: 'integer', name: 'minNoticeMinutes', defaultValue: 120 },
    { type: 'integer', name: 'maxAdvanceDays', defaultValue: 60 },
    { type: 'integer', name: 'bufferMinutes', defaultValue: 0 },
    // Empty: the appointment step from business hours (15 minutes).
    { type: 'integer', name: 'intervalMinutes' },
    { type: 'boolean', name: 'sendConfirmationEmail', defaultValue: true },
    { type: 'string', name: 'businessName', defaultValue: 'BeautyWithin' },
    { type: 'string', name: 'businessPhone' },
    { type: 'string', name: 'businessEmail' },
    { type: 'text', name: 'businessAddress' },
    // Customers may cancel or reschedule online until this many hours before the appointment; later they must call.
    { type: 'integer', name: 'changeCutoffHours', defaultValue: 24 },
    // Booking / cancellation policy shown before confirming. When set, customers must tick that they read it.
    { type: 'text', name: 'policyText' },
    // Link used in internal notifications; {id} is replaced by the appointment id.
    { type: 'string', name: 'appointmentLink' },
  ],
});
