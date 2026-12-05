import { z } from 'zod';
import { availabilitySchema, retellBookingSchema } from '../../modules/appointments/appointment.schema.js';
import { serviceInput } from '../../modules/services/service.schema.js';
import { leadSchema } from '../../modules/leads/lead.schema.js';
import { businessFacts } from '../../modules/businesses/business.service.js';
import { serviceDetailFields } from '../../modules/services/service.service.js';
import { gapReasons } from '../../modules/knowledge/knowledge.service.js';

const serviceId = z.string().trim().min(1).max(128);
const serviceIds = z.array(serviceId).min(1).max(8).refine(ids => new Set(ids).size === ids.length, 'Service IDs must be distinct.');
const place = z.string().trim().min(1).max(100);

export const retellArguments = {
  get_business_information: z.object({ fact: z.enum(businessFacts).optional() }).strict(),
  get_services: serviceInput,
  get_service_details: z.object({ service_ids: serviceIds, field: z.enum(serviceDetailFields).optional() }).strict(),
  search_business_knowledge: z.object({ question: z.string().trim().min(2).max(1000), service_ids: serviceIds.optional() }).strict(),
  verify_service_area: z.object({ service_ids: serviceIds, country: z.string().trim().regex(/^[A-Za-z]{2}$/), region: place.optional(),
    city: place.optional(), postal_code: z.string().trim().max(24).regex(/^[A-Za-z0-9][A-Za-z0-9 -]*$/).optional() }).strict(),
  log_knowledge_gap: z.object({ reason: z.enum(gapReasons), service_id: serviceId.optional(),
    question_summary: z.string().trim().min(2).max(160) }).strict(),
  check_availability: availabilitySchema.omit({ business_id: true }),
  create_appointment: retellBookingSchema,
  create_lead: leadSchema.omit({ business_id: true }),
} as const;
export type RetellFunction = keyof typeof retellArguments;
