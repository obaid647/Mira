import { z } from 'zod';
import { appointmentTools } from '../../modules/appointments/workflow.schema.js';
import { serviceIds } from '../../modules/services/service.schema.js';
import { classificationInput, optOutInput } from '../../modules/calls/reception-policy.js';
import { businessFacts } from '../../modules/businesses/business.service.js';
import { resolveServiceInput } from '../../modules/services/service-request.schema.js';
import { calculateEstimateInput } from '../../modules/pricing/pricing.schema.js';

export const retellArguments = {
  get_business_information: z.strictObject({ fact: z.enum(businessFacts).optional() }),
  resolve_service_request: resolveServiceInput,
  search_business_knowledge: z.strictObject({
    question: z.string().trim().min(2).max(1000),
    service_ids: serviceIds.optional(),
  }),
  calculate_estimate: calculateEstimateInput,
  ...appointmentTools,
  handle_call_policy: classificationInput,
  record_sms_opt_out: optOutInput,
} as const;
export type RetellFunction = keyof typeof retellArguments;
