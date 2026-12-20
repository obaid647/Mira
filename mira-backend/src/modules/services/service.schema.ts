import { z } from 'zod';
export const serviceId = z.string().trim().min(1).max(128);
export const serviceIds = z.array(serviceId).min(1).max(8).refine(ids => new Set(ids).size === ids.length, 'Service IDs must be distinct.').meta({ uniqueItems: true });
export const serviceInput = z.object({ service_query: z.string().trim().min(2).max(500) }).strict();
export const serviceSelectionFields = { service_ids: serviceIds.optional(), service_query: serviceInput.shape.service_query.optional() };
export const exactlyOneSelection = (args: { service_ids?: string[]; service_query?: string }) =>
  (args.service_ids !== undefined) !== (args.service_query !== undefined);
export const serviceSelectionConstraint = { oneOf: [{ required: ['service_ids'] }, { required: ['service_query'] }] };
