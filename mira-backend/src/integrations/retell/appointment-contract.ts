import type { RetellFunction } from './retell.schemas.js';

const reference = '00000000-0000-4000-8000-000000000001';
const appointment_ref = { appointment_id: reference, revision: 1, authorization: reference };
export const retellContract = {
  get_business_information: {
    description: 'Call with empty args at startup. Use the returned published facts. For a new question, send the specific question, optionally with a service selection or location, or select a structured fact.',
    example: {},
  },
  calculate_estimate: {
    description: 'Calculate a non-binding range for verified IDs or one service query. Send caller values with their units and a stable estimate_request_id. State the returned range, tax treatment and assumptions. Use a new ID after a correction.',
    example: { service_ids: ['VERIFIED_SERVICE_ID'], estimate_request_id: 'estimate-1',
      inputs: [{ fields: [{ field_id: 'quantity', value: '1.5', unit: 'hour' }] }] },
  },
  check_availability: {
    description: 'Find up to three local slots for one new service selection or an authorized appointment reference. Omit dates to find the earliest choice. Keep the returned slot ID and spoken time together.',
    example: { service_ids: ['VERIFIED_SERVICE_ID'] },
  },
  access_appointments: {
    description: 'Ask exactly "May I send a verification text to the number ending in XXXX?" and wait for an explicit yes before sending a phone. After browser confirmation, send the challenge ID to fetch page one. Send the grant and optional cursor for later pages.',
    example: { phone: '+15195550123' },
  },
  create_appointment: {
    description: 'After a complete signed booking confirmation and immediate assent, book the selected slot. Supply a verified grant or an estimate reference when policy requires it. Reuse the same request ID and arguments after a timeout.',
    example: { slot_id: reference, request_id: 'create-1', customer_name: 'Example Caller', customer_phone: '+15195550123' },
  },
  reschedule_appointment: {
    description: 'After confirming the original appointment and replacement time, move the original event in place. Retry with the same request ID and arguments.',
    example: { appointment_ref, slot_id: reference, request_id: 'reschedule-1' },
  },
  cancel_appointment: {
    description: 'After confirming the exact authorized appointment, cancel it. Retry with the same request ID and arguments.',
    example: { appointment_ref, request_id: 'cancel-1' },
  },
  create_lead: {
    description: 'After confirming the request and approved callback number, save one lead. A manual quote or sales inquiry can be a lead. Wait for lead_recorded before saying it was saved.',
    example: { customer_phone: '+15195550123', problem_description: 'A manual estimate for the requested work', request_id: 'lead-1' },
  },
} satisfies Record<RetellFunction, { description: string; example: object }>;
