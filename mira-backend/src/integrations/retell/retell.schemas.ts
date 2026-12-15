import { z } from 'zod';
import { appointmentTools } from '../../modules/appointments/workflow.schema.js';
import { serviceId, serviceIds, serviceInput } from '../../modules/services/service.schema.js';
import { classificationInput, optOutInput } from '../../modules/calls/reception-policy.js';
import { businessFacts } from '../../modules/businesses/business.service.js';
import { serviceDetailFields } from '../../modules/services/service.service.js';
import { gapReasons } from '../../modules/knowledge/knowledge.service.js';
import { serviceLocation } from '../../modules/service-area/service-area.schema.js';
import { calculateEstimateInput, pricingRequirementsInput } from '../../modules/pricing/pricing.schema.js';

export const retellArguments = {
  get_business_information: z.object({ fact: z.enum(businessFacts).optional() }).strict(),
  get_services: serviceInput,
  get_service_details: z.object({ service_ids: serviceIds, field: z.enum(serviceDetailFields).optional() }).strict(),
  search_business_knowledge: z.object({ question: z.string().trim().min(2).max(1000), service_ids: serviceIds.optional() }).strict(),
  verify_service_area: z.strictObject({ service_ids: serviceIds, ...serviceLocation.shape }),
  get_pricing_requirements: pricingRequirementsInput,
  calculate_estimate: calculateEstimateInput,
  log_knowledge_gap: z.object({ reason: z.enum(gapReasons), service_id: serviceId.optional(),
    question_summary: z.string().trim().min(2).max(160) }).strict(),
  ...appointmentTools,
  create_lead: z.strictObject({ action_token: z.uuid() }),
  request_crew_followup: z.strictObject({ action_token: z.uuid() }),
  log_call_classification: classificationInput,
  record_sms_opt_out: optOutInput,
} as const;
export type RetellFunction = keyof typeof retellArguments;
