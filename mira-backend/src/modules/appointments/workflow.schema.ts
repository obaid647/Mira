import { z } from 'zod';
import { serviceIds } from '../services/service.schema.js';
import { area } from '../pricing/pricing.schema.js';
import { routineIntents } from '../calls/reception-policy.js';
import { phoneSchema } from '../../utils/phone.js';

const id = z.uuid();
const text = (max: number) => z.string().trim().min(1).max(max);
export const actionKinds = ['CREATE_APPOINTMENT', 'RESCHEDULE_APPOINTMENT', 'CANCEL_APPOINTMENT'] as const;
export type ActionKind = typeof actionKinds[number];
export const staffActionKinds = ['CREATE_LEAD', 'REQUEST_STAFF_FOLLOWUP'] as const;
export const staffReasons = ['final_quote', 'estimate_review', 'unsupported_pricing', 'complex_request',
  'missing_information', 'appointment_assistance', 'manual_appointment_verification', 'complaint', 'warranty', 'human_requested'] as const;
export const appointmentTools = {
  check_availability: z.strictObject({
    service_ids: serviceIds,
    appointment_type_id: text(80).optional(),
    date: z.iso.date().optional(),
    date_from: z.iso.date().optional(),
    date_to: z.iso.date().optional(),
    period: z.enum(['morning', 'afternoon', 'evening', 'any']).default('any'),
    service_address: text(500).optional(),
    service_area: area.optional(),
    authorization: id.optional(),
    appointment_id: id.optional(),
  }),
  access_appointments: z.strictObject({
    phone: phoneSchema.optional(),
    challenge_id: id.optional(),
    include_appointments: z.boolean().optional(),
    authorization: id.optional(),
    after: id.optional(),
  }).refine(args => {
    if (args.phone !== undefined) return args.challenge_id === undefined && args.include_appointments === undefined
      && args.authorization === undefined && args.after === undefined;
    if (args.challenge_id !== undefined) return args.include_appointments !== undefined && args.authorization === undefined
      && args.after === undefined;
    return args.authorization !== undefined && args.include_appointments === undefined;
  }, 'Provide a phone number, a challenge with include_appointments, or a grant with an optional cursor.'),
  prepare_action: z.strictObject({
    action: z.enum([...actionKinds, ...staffActionKinds, 'WITHDRAW']),
    request_id: text(128),
    slot_id: id.optional(),
    appointment_id: id.optional(),
    authorization: id.optional(),
    action_token: id.optional(),
    customer_name: text(120).optional(),
    customer_phone: phoneSchema.optional(),
    problem_description: text(2000).optional(),
    estimate_id: id.optional(),
    lead_id: id.optional(),
    service_ids: serviceIds.optional(),
    service_location: text(500).optional(),
    reason: z.enum(staffReasons).optional(),
    urgency: z.enum(['unknown', 'routine', 'urgent']).optional(),
    routine_intents: z.array(z.enum(routineIntents)).min(1).max(routineIntents.length).optional(),
  }),
  commit_action: z.strictObject({ action_token: id }),
  get_action_status: z.strictObject({ action_token: id }),
};
export type SearchInput = z.output<typeof appointmentTools.check_availability>;
export type PrepareInput = z.output<typeof appointmentTools.prepare_action>;
export const frozenPayload = z.object({
  typeId: text(80),
  typeName: text(200),
  services: z.array(z.strictObject({ id: text(128), name: text(200) })).min(1),
  customer_name: text(120).optional(),
  customer_phone: phoneSchema.optional(),
  problem_description: text(2000).optional(),
  smsQuestions: z.array(z.strictObject({ purpose: z.enum(['appointment_updates', 'reminders']), question: z.string() })).default([]),
  smsGranted: z.array(z.enum(['appointment_updates', 'reminders'])).default([]),
  estimate_id: id.optional(),
  calendarLocation: z.string().max(1024).optional(),
  calendarId: text(1024),
  googleSubject: z.string().nullable(),
});
export const slotScope = z.strictObject({ typeId: text(80), serviceIds, address: text(500).optional(), area: area.optional() });
const dateTime = z.iso.datetime({ offset: true });
export const outcome = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.enum(['verification_required', 'invalid_verification', 'stale_slot', 'policy_restriction', 'staff_review_required',
      'provider_unavailable', 'operation_pending', 'uncertain_outcome', 'booking_conflict', 'withdrawn', 'action_expired', 'stale_action', 'missing_information']),
    reason: z.string().optional()
  }),
  z.strictObject({ status: z.literal('choose_type'), appointment_types: z.array(z.object({ id: text(80), name: text(200) })) }),
  z.strictObject({
    status: z.enum(['available', 'no_availability']),
    timezone: z.string(),
    available_slots: z.array(z.strictObject({ start: dateTime, end: dateTime, slot_id: id })).max(3)
  }),
  z.strictObject({ status: z.literal('confirmation_required'), action_token: id, question: z.string(), expires_at: dateTime,
    sms_questions: z.array(z.object({ purpose: z.enum(['appointment_updates', 'reminders']), question: z.string() })).optional() }),
  z.strictObject({ status: z.enum(['confirmed', 'rescheduled', 'cancelled']), appointment_id: id, revision: z.number().int().positive() }),
  z.strictObject({ status: z.literal('verification_started'), challenge_id: id }),
  z.strictObject({ status: z.literal('verified'), authorization: id, expires_at: dateTime }),
  z.strictObject({ status: z.literal('lead_recorded'), lead_id: id }),
  z.strictObject({ status: z.literal('followup_recorded'), followup_id: id,
    followup_status: z.enum(['pending', 'acknowledged', 'in_progress', 'completed', 'cancelled']),
    callback_available: z.boolean(), callback_within_minutes: z.number().optional(),
    notification_status: z.enum(['queued', 'queue_only', 'tracked']),
    notification_outcomes: z.array(z.object({ id, state: z.enum([
      'SCHEDULED', 'PENDING', 'CLAIMED', 'ACCEPTED', 'DELIVERED', 'FAILED', 'UNDELIVERED', 'SUPPRESSED', 'INVALIDATED', 'UNKNOWN',
    ]) })) }),
  z.strictObject({
    status: z.literal('appointments'),
    authorization: id,
    expires_at: dateTime,
    appointments: z.array(z.strictObject({
      appointment_id: id,
      start: dateTime,
      end: dateTime,
      appointment_type: z.string().nullable(),
      services: z.array(z.string()),
      service_ids: serviceIds,
      status: z.enum(['confirmed', 'pending'])
    })),
    next_cursor: id.nullable()
  }),
]);
export type Outcome = z.output<typeof outcome>;

