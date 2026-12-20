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
    description: 'Find up to three local slots for one new service selection or an authorized appointment reference. Omit dates to find the earliest choice. Keep the returned slot ID and spoken time together. An availability inquiry only calls this search.',
    example: { service_ids: ['VERIFIED_SERVICE_ID'] },
  },
  access_appointments: {
    description: 'Ask exactly "May I send a verification text to the number ending in XXXX?" and wait for an explicit yes before sending a phone. After browser confirmation, send the challenge ID to fetch page one. Send the grant and optional cursor for later pages.',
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
