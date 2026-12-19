import type { appointmentTools } from '../../modules/appointments/workflow.schema.js';
const token = '00000000-0000-4000-8000-000000000001';
export const appointmentContract = {
  check_availability: {
    description: 'Find up to three eligible slots for the complete service scope. Omit dates for earliest, or provide date or both date_from and date_to. Copy the slot ID after selection.',
    example: { service_ids: ['VERIFIED_SERVICE_ID'] }
  },
  prepare_action: {
    description: 'Prepare the exact appointment, lead or staff follow-up. Ask optional sms_questions separately in order, then read question verbatim and wait for clear direct assent, including conversational assent such as "sounds good". If interrupted or unclear, repeat the full question with the same token. Use WITHDRAW if the caller refuses the action or changes its details.',
    example: {
      action: 'CREATE_APPOINTMENT',
      request_id: 'booking-1',
      slot_id: token,
      customer_name: 'Example Caller',
      customer_phone: '+15195550123'
    }
  },
  access_appointments: {
    description: 'Use a phone number to request separate SMS consent and submit it again after consent. After the caller reports browser confirmation, use the challenge ID with include_appointments true or false. Use the grant with the optional cursor for later pages. Keep grants private and offer enabled staff help when verification fails.',
    example: { phone: '+15195550123' }
  },
  commit_action: {
    description: 'Execute the stored proposal after a complete readback and clear direct assent such as "yeah." Use only the prepared token. Repeat the full question with the same token if confirmation is required. Use the returned action status to describe the outcome.',
    example: { action_token: token }
  },
  get_action_status: {
    description: 'Read the durable result using the original action token after an execution timeout or uncertain outcome.',
    example: { action_token: token }
  },
} satisfies Record<keyof typeof appointmentTools, { description: string, example: object }>;

export const communicationsContract = {
  handle_call_policy: {
    description: 'Apply live marketing, correction, safety, complaint, or human transfer policy. Read a returned confirmation question verbatim and retry with the same request ID and intents after the caller answers. Transfer only using a fresh transfer_available destination.',
    example: { request_id: 'intent-1', intents: ['human_assistance'] }
  },
  record_sms_opt_out: { description: 'Handle the caller’s request to stop SMS for this business. Read the returned question verbatim and repeat with the same scope after the caller confirms.',
    example: { purpose: 'all' } },
};

