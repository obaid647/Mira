import type { appointmentTools } from '../../modules/appointments/workflow.schema.js';
const token = '00000000-0000-4000-8000-000000000001';
export const appointmentContract = {
  check_availability: {
    description: 'Find up to three eligible slots for the complete service scope. Omit dates for earliest, or provide date or both date_from and date_to. Copy the slot ID after selection.',
    example: { service_ids: ['VERIFIED_SERVICE_ID'] }
  },
  prepare_action: {
    description: 'Prepare the exact appointment, lead or staff follow-up. Ask each optional sms_questions entry separately in order, then read question exactly and wait for confirmation. Use WITHDRAW after a correction.',
    example: {
      action: 'CREATE_APPOINTMENT',
      request_id: 'booking-1',
      slot_id: token,
      customer_name: 'Example Caller',
      customer_phone: '+15195550123'
    }
  },
  create_appointment: {
    description: 'Book the exact confirmed prepared appointment. Announce success only for confirmed.',
    example: { action_token: token }
  },
  cancel_appointment: {
    description: 'Execute the verified cancellation after exact confirmation. Announce cancellation only for cancelled.',
    example: { action_token: token }
  },
  reschedule_appointment: {
    description: 'Execute the verified move after exact confirmation. Announce the change only for rescheduled.',
    example: { action_token: token }
  },
  start_appointment_verification: {
    description: 'Check for private verification capture and explicit verification SMS consent. Follow staff fallback when returned.',
    example: { phone: '+15195550123' }
  },
  verify_appointment_customer: {
    description: 'Check the challenge using the approved private capture channel. Never ask the caller to speak a code or include it in tool arguments.',
    example: { challenge_id: token }
  },
  lookup_appointment: {
    description: 'List upcoming appointments belonging to the verified contact. Ask the caller to choose before preparing a change.',
    example: { authorization: token }
  },
  get_action_status: {
    description: 'Read the durable result for this action. Use after interruptions and uncertain responses.',
    example: { action_token: token }
  },
} satisfies Record<keyof typeof appointmentTools, { description: string, example: object }>;

export const communicationsContract = {
  create_lead: { description: 'Record a CREATE_LEAD prepared action after exact caller confirmation.', example: { action_token: token } },
  request_crew_followup: { description: 'Record a REQUEST_STAFF_FOLLOWUP prepared action after exact caller confirmation. Report the request and notification outcomes separately.', example: { action_token: token } },
  log_call_classification: { description: 'Record the current caller intents. Read any returned question verbatim and repeat with the same request ID and intents after the customer answers. Use a new request ID for a correction.',
    example: { request_id: 'intent-1', intents: ['new_service_inquiry'] } },
  record_sms_opt_out: { description: 'Handle the caller’s request to stop SMS for this business. Read the returned question verbatim and repeat with the same scope after the caller confirms.',
    example: { purpose: 'all' } },
};

