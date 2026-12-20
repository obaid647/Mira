import { z } from 'zod';
import { exactlyOneSelection, serviceIds, serviceSelectionConstraint, serviceSelectionFields } from '../services/service.schema.js';
import { serviceLocation } from '../service-area/service-area.schema.js';
import { phoneSchema } from '../../utils/phone.js';
import { startMinuteBounds } from './availability.service.js';

const id = z.uuid();
const text = (max: number) => z.string().trim().min(1).max(max);
const requestId = text(128);
const revision = z.number().int().positive();
const appointmentRef = z.strictObject({ appointment_id: id, revision, authorization: id });
const newBookingOnly = ['service_ids', 'service_query', 'appointment_type_id', 'location', 'authorization'] as const;
const localTime = z.string().length(5).regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, 'Use 24-hour time in HH:mm format.');
const dates = {
  date: z.iso.date().optional(),
  date_from: z.iso.date().optional(),
  date_to: z.iso.date().optional(),
  period: z.enum(['morning', 'afternoon', 'evening', 'any']).default('any'),
};
export const actionKinds = ['CREATE_APPOINTMENT', 'RESCHEDULE_APPOINTMENT', 'CANCEL_APPOINTMENT'] as const;
export type ActionKind = typeof actionKinds[number];

export const appointmentTools = {
  check_availability: z.strictObject({
    ...dates, ...serviceSelectionFields,
    preferred_time: localTime.optional(),
    time_from: localTime.optional(),
    time_to: localTime.optional(),
    appointment_ref: appointmentRef.optional(),
    appointment_type_id: text(80).optional(),
    location: serviceLocation.partial({ country: true }).extend({ address: text(500).optional() }).optional(),
    authorization: id.optional(),
  }).refine(args => args.appointment_ref
    ? newBookingOnly.every(field => args[field] === undefined)
    : exactlyOneSelection(args), 'Provide a service selection for booking or an authorized appointment reference for a move.')
    .refine(args => args.date ? !args.date_from && !args.date_to : Boolean(args.date_from) === Boolean(args.date_to),
      'Provide a single date or both dates of a range.')
    .refine(args => {
      const { first, last } = startMinuteBounds(args);
      return first <= last;
    }, 'Provide a time range that is in order and overlaps the selected period.').meta({
        oneOf: [
          { ...serviceSelectionConstraint, not: { required: ['appointment_ref'] } },
          { required: ['appointment_ref'], not: { anyOf: newBookingOnly.map(field => ({ required: [field] })) } },
        ],
        dependentRequired: { date_from: ['date_to'], date_to: ['date_from'] },
        not: { anyOf: [{ required: ['date', 'date_from'] }, { required: ['date', 'date_to'] }] },
      }),
  access_appointments: z.strictObject({
    phone: phoneSchema.optional(), challenge_id: id.optional(), authorization: id.optional(), after: id.optional(),
  }).refine(args => [args.phone, args.challenge_id, args.authorization].filter(Boolean).length === 1
    && (!args.after || !!args.authorization), 'Provide a phone number, a challenge ID, or a grant with an optional cursor.').meta({
      oneOf: [{ required: ['phone'] }, { required: ['challenge_id'] }, { required: ['authorization'] }],
      dependentRequired: { after: ['authorization'] },
    }),
  create_appointment: z.strictObject({
    request_id: requestId, slot_id: id, customer_name: text(120), customer_phone: phoneSchema,
    estimate_id: id.optional(), authorization: id.optional(),
  }),
  reschedule_appointment: z.strictObject({ request_id: requestId, appointment_ref: appointmentRef, slot_id: id }),
  cancel_appointment: z.strictObject({ request_id: requestId, appointment_ref: appointmentRef }),
  create_lead: z.strictObject({
    request_id: requestId, customer_phone: phoneSchema, problem_description: text(1000),
    customer_name: text(120).optional(), service_location: text(500).optional(), service_ids: serviceIds.optional(),
    authorization: id.optional(),
  }),
} as const;
export type SearchInput = z.output<typeof appointmentTools.check_availability>;
export type LeadInput = z.output<typeof appointmentTools.create_lead>;
export type WriteInput =
  | (z.output<typeof appointmentTools.create_appointment> & { kind: 'CREATE_APPOINTMENT' })
  | (z.output<typeof appointmentTools.reschedule_appointment> & { kind: 'RESCHEDULE_APPOINTMENT' })
  | (z.output<typeof appointmentTools.cancel_appointment> & { kind: 'CANCEL_APPOINTMENT' });
export const frozenPayload = z.object({
  typeId: text(80),
  typeName: text(200),
  services: z.array(z.strictObject({ id: text(128), name: text(200) })).min(1),
  calendarId: text(1024),
  googleSubject: z.string().nullable(),
});
export const slotScope = z.strictObject({
  typeId: text(80), serviceIds, address: text(500).optional(),
  location: z.strictObject({ country: z.string(), region: z.string(), city: z.string(), postal_code: z.string() }).optional(),
});
const dateTime = z.iso.datetime({ offset: true });
const serviceChoice = z.object({ service_id: z.string(), name: z.string() });
const unavailableOutcome = z.strictObject({
  status: z.enum(['verification_required', 'invalid_verification', 'stale_slot', 'policy_restriction', 'staff_review_required',
    'provider_unavailable', 'operation_pending', 'booking_conflict', 'stale_action', 'missing_information', 'unsupported_location', 'coverage_conflict']),
  reason: z.string().optional(),
});
const availabilityOutcomes = [
  z.strictObject({ status: z.literal('missing_location'), missing_fields: z.array(z.string()).min(1) }),
  z.strictObject({
    status: z.literal('clarify_service'), matches: z.array(serviceChoice),
    candidates: z.array(serviceChoice.extend({ offered: z.boolean() })),
    unresolved: z.array(z.object({ query: z.string(), reason: z.string() })),
  }),
  z.strictObject({ status: z.literal('choose_type'), appointment_types: z.array(z.object({ id: text(80), name: text(200) })) }),
  z.strictObject({
    status: z.enum(['available', 'no_availability']),
    timezone: z.string(),
    services: z.array(serviceChoice),
    appointment_type: z.string(),
    location_label: z.string().optional(),
    estimate_required: z.boolean(),
    fee_policy: z.string().optional(),
    expires_at: dateTime.optional(),
    available_slots: z.array(z.strictObject({
      start: dateTime, end: dateTime, slot_id: id, spoken_time: z.string(), matches_preferred_time: z.boolean().optional(),
    })).max(3),
  }),
] as const;
const writeOutcomes = [
  z.strictObject({ status: z.enum(['confirmed', 'rescheduled', 'cancelled']), appointment_id: id, revision }),
  z.strictObject({ status: z.literal('lead_recorded'), lead_id: id }),
] as const;
const accessOutcomes = [
  z.strictObject({ status: z.literal('confirmation_required'), question: z.string() }),
  z.strictObject({ status: z.literal('verification_started'), challenge_id: id }),
  z.strictObject({ status: z.literal('verified'), authorization: id, expires_at: dateTime }),
  z.strictObject({
    status: z.literal('appointments'), authorization: id, expires_at: dateTime,
    appointments: z.array(z.strictObject({
      appointment_id: id, revision, start: dateTime, end: dateTime, spoken_time: z.string(),
      appointment_type: z.string().nullable(), services: z.array(z.string()), service_ids: serviceIds,
      location_label: z.string().optional(), fee_policy: z.string().optional(), status: z.enum(['confirmed', 'pending']),
    })),
    next_cursor: id.nullable(),
  }),
] as const;
export const availabilityOutcome = z.discriminatedUnion('status', [unavailableOutcome, ...availabilityOutcomes]);
export const writeOutcome = z.discriminatedUnion('status', [unavailableOutcome, ...writeOutcomes]);
export const accessOutcome = z.discriminatedUnion('status', [unavailableOutcome, ...accessOutcomes]);
export const outcome = z.discriminatedUnion('status', [unavailableOutcome, ...availabilityOutcomes, ...writeOutcomes, ...accessOutcomes]);
export type Outcome = z.output<typeof outcome>;
