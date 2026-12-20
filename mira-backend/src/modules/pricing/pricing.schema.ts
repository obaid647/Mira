import { z } from 'zod';
import { serviceLocation } from '../service-area/service-area.schema.js';
import { exactlyOneSelection, serviceId, serviceSelectionConstraint, serviceSelectionFields } from '../services/service.schema.js';

const fieldId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/);
const rawValue = z.union([z.string().trim().min(1).max(200), z.boolean(), z.null()]);
const inputField = z.strictObject({
  field_id: fieldId,
  value: rawValue.describe('Copy the caller value. Send decimals as plain strings, booleans as booleans, and explicitly unknown values as null.'),
  unit: z.string().trim().min(1).max(80).optional()
    .describe('Use the approved unit ID when it matches the caller’s measurement. Otherwise preserve the caller’s unit wording.'),
});
export const calculateEstimateInput = z.strictObject({
  ...serviceSelectionFields,
  estimate_request_id: z.string().trim().min(1).max(128),
  inputs: z.array(z.strictObject({ service_id: serviceId.optional(), fields: z.array(inputField).max(100) })).max(8).default([]),
  location: serviceLocation.optional(),
}).refine(exactlyOneSelection, 'Provide service IDs or one service query.').meta(serviceSelectionConstraint);
export type CalculateEstimateInput = z.output<typeof calculateEstimateInput>;
export type EstimateInputs = { service_id: string; fields: z.output<typeof inputField>[] }[];

export const pricingSource = z.object({ sheet: z.string(), row: z.number().int().positive().optional(), key: z.string().optional() });
const metadata = {
  success: z.literal(true), is_sample_data: z.boolean(), configuration_version_id: z.string(), publication_revision: z.number().int(),
  configuration_version: z.string().optional(), workbook_sha256: z.string().optional(),
};
const refusal = {
  ...metadata, reason: z.string(),
  service_ids: z.array(serviceId).optional(),
};
const amount = z.string().regex(/^\d+(?:\.\d+)?$/);
const fieldIssue = z.object({ service_id: serviceId, field_id: fieldId, question: z.string(),
  issue: z.enum(['missing', 'invalid_value', 'invalid_unit']), unit: fieldId.optional(), allowed_values: z.array(z.string()).optional() });
export type FieldIssue = z.output<typeof fieldIssue>;
export const estimateAssumption = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('approved_default'), service_id: serviceId, field_id: fieldId,
    label: z.string(), value: rawValue, unit: fieldId.optional() }),
  z.object({ kind: z.literal('materials_included'), service_id: serviceId, included: z.boolean() }),
]);
export type EstimateAssumption = z.output<typeof estimateAssumption>;
export const estimateResponse = z.union([
  z.object({ ...metadata, status: z.literal('estimated'), service_ids: z.array(serviceId).optional(), estimate_id: z.uuid(), currency: z.string().length(3),
    tax_status: z.enum(['included', 'excluded']), total_low: amount, total_high: amount, assumptions: z.array(estimateAssumption),
    non_binding: z.literal(true), requires_staff_review: z.literal(true) }),
  z.object({ ...metadata, status: z.literal('missing_information'), fields: z.array(fieldIssue).min(1) }),
  z.object({ ...metadata, status: z.literal('missing_location'), missing_fields: z.array(z.string()).min(1) }),
  z.object({ ...metadata, status: z.literal('clarify_service'), matches: z.array(z.object({ service_id: serviceId, name: z.string() })),
    candidates: z.array(z.object({ service_id: serviceId, name: z.string(), offered: z.boolean() })),
    unresolved: z.array(z.object({ query: z.string(), reason: z.string() })) }),
  z.object({ ...refusal, status: z.enum(['manual_quote_required', 'unsupported_location', 'coverage_conflict', 'estimates_disabled']) }),
]);
