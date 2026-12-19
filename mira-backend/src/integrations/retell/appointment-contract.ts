import type { appointmentTools } from '../../modules/appointments/workflow.schema.js';
const token = '00000000-0000-4000-8000-000000000001';
export const appointmentContract = {
  check_availability: {
    description: 'Find up to three eligible slots for the complete service scope. Omit dates for earliest, or provide date or both date_from and date_to. Copy the slot ID after selection.',
    example: { service_ids: ['VERIFIED_SERVICE_ID'] }
  },
  prepare_action: {
    description: 'Prepare the exact appointment, lead or staff follow-up. Ask optional sms_questions separately in order, then read question verbatim and wait for a direct, complete affirmative reply. If interrupted or unclear, repeat the full question with the same token. Use WITHDRAW if the caller refuses the action or changes its details.',
    example: {
      action: 'CREATE_APPOINTMENT',
      request_id: 'booking-1',
      slot_id: token,
      customer_name: 'Example Caller',
      customer_phone: '+15195550123'
    }
  },
  create_appointment: {
    description: 'Book the prepared appointment after the full readback and a direct affirmative reply. If confirmation_required, repeat the full question and keep the token. Announce success only for confirmed.',
    example: { action_token: token }
  },
  cancel_appointment: {
    description: 'Execute the verified cancellation after the full readback and a direct affirmative reply. If confirmation_required, repeat the full question and keep the token. Announce cancellation only for cancelled.',
    example: { action_token: token }
  },
  reschedule_appointment: {
    description: 'Execute the verified move after the full readback and a direct affirmative reply. If confirmation_required, repeat the full question and keep the token. Announce the change only for rescheduled.',
    example: { action_token: token }
  },
  start_appointment_verification: {
    description: 'Start private SMS link verification for the supplied number. Ask the consent question exactly and call again after an affirmative reply. Ask the caller to confirm on the private page, then use the returned challenge ID. Offer staff assistance when verification is unavailable.',
    example: { phone: '+15195550123' }
  },
  verify_appointment_customer: {
    description: 'After the caller confirms on the private SMS page, submit only the challenge ID to retrieve the authorization for this call. Keep the authorization in tool context. Offer staff assistance if verification cannot be completed.',
    example: { challenge_id: token }
  },
  lookup_appointment: {
    description: 'List upcoming appointments belonging to the verified contact. Ask the caller to choose before preparing a change.',
    example: { authorization: token }
  },
  get_action_status: {
    description: 'Read the durable result using the original action token after an execution timeout or uncertain outcome.',
    example: { action_token: token }
  },
} satisfies Record<keyof typeof appointmentTools, { description: string, example: object }>;

export const communicationsContract = {
  create_lead: { description: 'Record a CREATE_LEAD prepared action after the full readback and a direct affirmative reply. If confirmation_required, repeat the full question and keep the token.', example: { action_token: token } },
  request_crew_followup: { description: 'Record a REQUEST_STAFF_FOLLOWUP prepared action after the full readback and a direct affirmative reply. If confirmation_required, repeat the full question and keep the token. Report the request and notification outcomes separately.', example: { action_token: token } },
  log_call_classification: { description: 'Record the current caller intents. Read any returned question verbatim and repeat with the same request ID and intents after the customer answers. Use a new request ID for a correction.',
    example: { request_id: 'intent-1', intents: ['new_service_inquiry'] } },
  record_sms_opt_out: { description: 'Handle the caller’s request to stop SMS for this business. Read the returned question verbatim and repeat with the same scope after the caller confirms.',
    example: { purpose: 'all' } },
};

