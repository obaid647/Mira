import { z } from 'zod';
import { availabilitySchema, retellBookingSchema } from '../../modules/appointments/appointment.schema.js';
import { serviceInput } from '../../modules/services/service.schema.js';
import { leadSchema } from '../../modules/leads/lead.schema.js';

export const retellArguments = {
  get_business_information: z.object({}).strict(),
  get_services: serviceInput.omit({ business_id: true }),
  check_availability: availabilitySchema.omit({ business_id: true }),
  create_appointment: retellBookingSchema,
  create_lead: leadSchema.omit({ business_id: true }),
} as const;
export type RetellFunction = keyof typeof retellArguments;
