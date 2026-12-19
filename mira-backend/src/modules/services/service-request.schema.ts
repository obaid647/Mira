import { z } from 'zod';
import { requirementsResponse } from '../pricing/pricing.schema.js';
import { serviceLocation } from '../service-area/service-area.schema.js';
import { serviceDetailFields } from './service.service.js';
import { serviceIds, serviceInput } from './service.schema.js';

export const resolveServiceInput = z.strictObject({
  purpose: z.enum(['information', 'coverage', 'estimate', 'booking']),
  service_query: serviceInput.shape.service_query.optional(),
  service_ids: serviceIds.optional(),
  location: serviceLocation.optional(),
  detail_field: z.enum([...serviceDetailFields, 'all']).optional(),
}).refine(args => {
  if (args.service_query !== undefined) return args.service_ids === undefined;
  return args.service_ids !== undefined && (args.purpose === 'coverage'
    || (args.purpose === 'information' && args.detail_field !== undefined));
}, 'Provide the original service query, or verified IDs for a detail or coverage follow-up.');

export type ResolveServiceInput = z.output<typeof resolveServiceInput>;

const workbookSources = z.array(z.object({
  sheet: z.string(), row: z.number().int().positive().optional(), key: z.string().optional(),
}));
export const resolveServiceOutcome = z.strictObject({
  success: z.literal(true), is_sample_data: z.boolean(), configuration_version_id: z.string(),
  publication_revision: z.number().int(), knowledge_version: z.string().nullable(),
  status: z.enum(['supported', 'partial', 'ambiguous', 'unsupported', 'unavailable']),
  matches: z.array(z.object({ service_id: z.string(), name: z.string(), description: z.string(), sources: workbookSources,
    duration_minutes: z.number().int().positive().nullable(), emergency_eligible: z.boolean() })),
  candidates: z.array(z.object({ service_id: z.string(), name: z.string(), offered: z.boolean() })),
  unresolved: z.array(z.object({ query: z.string(), reason: z.enum(['unmatched', 'not_offered', 'ambiguous']) })),
  details: z.strictObject({
    status: z.enum(['verified', 'missing']),
    results: z.array(z.object({ service_id: z.string(), name: z.string(), status: z.enum(['verified', 'missing']), sources: workbookSources,
      facts: z.array(z.object({ field: z.enum(serviceDetailFields), value: z.string().nullable() })) })),
  }).optional(),
  coverage: z.strictObject({
    status: z.enum(['supported', 'unsupported', 'ambiguous', 'unavailable', 'missing_location']),
    missing_fields: z.array(z.enum(['country', 'region', 'city', 'postal_code'])).optional(),
    results: z.array(z.object({ service_id: z.string(), status: z.enum(['supported', 'unsupported', 'ambiguous']),
      missing_fields: z.array(z.enum(['region', 'city', 'postal_code'])),
      sources: z.array(z.object({ sheet: z.string(), row: z.number().int().positive(), area_id: z.string() })) })),
    expires_at: z.iso.datetime().optional(),
    service_area: z.strictObject({ location: serviceLocation, area_token: z.string() }).optional(),
  }).optional(),
  pricing: requirementsResponse.optional(),
});
