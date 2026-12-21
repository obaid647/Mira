import type { RetellFunction } from './retell.schemas.js';

const reference = '00000000-0000-4000-8000-000000000001';
const appointment_ref = { appointment_id: reference, revision: 1, authorization: reference };
export const retellContract = {
  get_business_information: {
    description: 'Call with empty args at startup. Use the returned published facts. For a new question, send the specific question, optionally with a service selection or location, or select a structured fact.',
    example: {},
  },
  calculate_estimate: {
    description: 'Calculate a non-binding range for verified IDs or one service query. Use the approved field IDs and questions from business information. Gather the listed location fields first and send the caller’s values and units. For missing_information or missing_location, use the approved corrections, keep valid answers and known location, and resend the full request with the same estimate_request_id. Report a range only on estimated.',
    example: { service_ids: ['VERIFIED_SERVICE_ID'], estimate_request_id: 'estimate-1', inputs: [] },
  },
  check_availability: {
    description: 'Find up to three slots for a service selection or an authorized appointment reference. Include known local dates and use preferred_time for an exact start, time_from or time_to for inclusive start bounds, and period for a part of the day. Times use 24-hour HH:mm in the business timezone. Exact matches come first. A false matches_preferred_time marks an alternative. Reuse matching unexpired slots for the same scope and search again when none satisfies the new request. For an availability-only inquiry, use this search alone.',
    example: { service_ids: ['VERIFIED_SERVICE_ID'], preferred_time: '10:00' },
  },
  access_appointments: {
    description: 'Identify the phone number and ask permission to send a verification text before calling with phone. Name the full number or use the last four digits of the number the caller is calling from. If they change numbers, name the new full number and get fresh consent. After a clear affirmative, send phone. On confirmation_required, rephrase the suggested question and wait for consent before retrying. After the caller reports completing private browser verification, send challenge_id to retrieve the verified appointments and grant. Send the grant and optional cursor for later pages.',
    example: { phone: '+15195550123' },
  },
  create_appointment: {
    description: 'Book the selected slot once the caller clearly wants to book. If they requested a booking and pick an offered time, call this tool immediately once the required details are known. Supply a verification grant or estimate reference when required. Report success only on confirmed. Retry with the same request ID and arguments.',
    example: { slot_id: reference, request_id: 'create-1', customer_name: 'Example Caller', customer_phone: '+15195550123' },
  },
  reschedule_appointment: {
    description: 'Move the identified, verified appointment in place once the caller clearly wants to reschedule and selects a replacement slot. Report success only on rescheduled. Retry with the same request ID and arguments.',
    example: { appointment_ref, slot_id: reference, request_id: 'reschedule-1' },
  },
  cancel_appointment: {
    description: 'Cancel the identified, verified appointment once the caller clearly requests cancellation. Report success only on cancelled. Retry with the same request ID and arguments.',
    example: { appointment_ref, request_id: 'cancel-1' },
  },
  create_lead: {
    description: 'Save a lead once the caller clearly wants staff follow-up and the callback number is known and authorized. A manual quote or sales inquiry can be a lead. Report success only on lead_recorded. Retry with the same request ID and arguments.',
    example: { customer_phone: '+15195550123', problem_description: 'A manual estimate for the requested work', request_id: 'lead-1' },
  },
} satisfies Record<RetellFunction, { description: string; example: object }>;
