import { z } from 'zod';
import { appointmentTools } from '../../modules/appointments/workflow.schema.js';
import { serviceSelectionFields } from '../../modules/services/service.schema.js';
import { serviceLocation } from '../../modules/service-area/service-area.schema.js';
import { serviceDetailFields } from '../../modules/services/service.service.js';
import { businessFacts } from '../../modules/businesses/business.service.js';
import { calculateEstimateInput } from '../../modules/pricing/pricing.schema.js';

export const retellArguments = {
  get_business_information: z.strictObject({
    fact: z.enum(businessFacts).optional(),
    question: z.string().trim().min(2).max(1000).optional(),
    ...serviceSelectionFields,
    location: serviceLocation.optional(),
    detail_field: z.enum([...serviceDetailFields, 'all']).optional(),
  }).refine(args => {
    if (args.fact) return !args.question && !args.service_ids && !args.service_query && !args.location && !args.detail_field;
    if (args.service_ids && args.service_query) return false;
    return !(args.location || args.detail_field) || !!(args.service_ids || args.service_query);
  }, 'Use a structured fact selector, or a question with optional service scope. Coverage and service details require service scope.').meta({ not: { required: ['service_ids', 'service_query'] } }),
  calculate_estimate: calculateEstimateInput,
  ...appointmentTools,
} as const;
export type RetellFunction = keyof typeof retellArguments;
export const directWriteTools = new Set<RetellFunction>(['create_appointment', 'reschedule_appointment', 'cancel_appointment', 'create_lead']);
