import React from 'react';

/** Settings drawer of the reminder node: nothing to configure here, so it explains what the node does. */
export default function ReviewReminderInstructionFieldset() {
  return (
    <div style={{ fontSize: 13, lineHeight: 1.6 }}>
      <p style={{ marginTop: 0 }}>This node has no settings. Use it in a <strong>schedule</strong> workflow (for example every 15 minutes).</p>
      <p>Each run schedules reminders for invitation emails that were sent successfully, then sends the reminders that are due: at most two per invitation, one email per appointment (all technicians still to review in one email). Before every send it checks again that the appointment is completed, no review was submitted, the link is unused, not revoked or expired, and the customer still accepts email.</p>
      <p style={{ marginBottom: 0 }}>Running it twice, or retrying it, never sends a reminder twice. Admins and Managers get an in-app notification for every reminder sent. The schedule and options are in Customers → Customer Reviews → Review reminders.</p>
    </div>
  );
}
