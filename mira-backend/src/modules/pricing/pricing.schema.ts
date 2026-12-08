import { z } from 'zod';
import { serviceLocation } from '../service-area/service-area.schema.js';
import { serviceId, serviceIds, serviceInput } from '../services/service.schema.js';

const fieldId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/);
export const area = z.strictObject({ location: serviceLocation, area_token: z.string().min(1).max(80).optional() });
const rawValue = z.union([z.string().trim().min(1).max(200), z.boolean(), z.null()]);
const inputField = z.strictObject({
  field_id: fieldId,
  value: rawValue.describe('Copy the caller value. Send decimals as plain strings, booleans as booleans, and explicitly unknown values as null.'),
  unit: fieldId.optional().describe('For a quantity, copy the configured unit only if it matches the caller’s measurement.'),
});
export const pricingRequirementsInput = serviceInput.extend({ service_ids: serviceIds, service_area: area.optional() });
export const calculateEstimateInput = z.strictObject({
  pricing_context_id: z.uuid(), service_ids: serviceIds,
  estimate_request_id: z.string().trim().min(1).max(128),
  inputs: z.array(z.strictObject({ service_id: serviceId, fields: z.array(inputField).max(100) })).max(8),
  service_area: area.optional(),
});
export type PricingRequirementsInput = z.output<typeof pricingRequirementsInput>;
export type CalculateEstimateInput = z.output<typeof calculateEstimateInput>;
export type AreaEvidence = z.output<typeof area>;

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
  issue: z.enum(['missing', 'invalid_value', 'invalid_unit']) });
export type FieldIssue = z.output<typeof fieldIssue>;
export const estimateAssumption = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('approved_default'), service_id: serviceId, field_id: fieldId,
    label: z.string(), value: rawValue, unit: fieldId.optional() }),
  z.object({ kind: z.literal('materials_included'), service_id: serviceId, included: z.boolean() }),
]);
export type EstimateAssumption = z.output<typeof estimateAssumption>;
export const requirementsResponse = z.union([
  z.object({ ...metadata, status: z.literal('requirements_available'), pricing_context_id: z.uuid(), expires_at: z.iso.datetime(),
    sources: z.array(pricingSource), services: z.array(z.object({ service_id: serviceId, name: z.string(), fields: z.array(z.object({
      field_id: fieldId, label: z.string(), question: z.string(), data_type: z.enum(['number', 'integer', 'boolean', 'enum']),
      required: z.boolean(), integer_only: z.boolean(), unit: fieldId.optional(), min: amount.optional(), max: amount.optional(),
      allowed_values: z.array(z.string()), approved_default: rawValue.optional(),
    })) })) }),
  z.object({ ...refusal, status: z.enum(['estimates_disabled', 'manual_quote_required', 'unsupported_service',
    'ambiguous_service', 'pricing_configuration_conflict', 'service_area_verification_required', 'configuration_unavailable']) }),
]);
export const estimateResponse = z.union([
  z.object({ ...metadata, status: z.literal('estimated'), estimate_id: z.uuid(), currency: z.string().length(3),
    tax_status: z.enum(['included', 'excluded']), total_low: amount, total_high: amount, assumptions: z.array(estimateAssumption),
    non_binding: z.literal(true), requires_staff_review: z.literal(true) }),
  z.object({ ...metadata, status: z.literal('missing_information'), fields: z.array(fieldIssue).min(1) }),
  z.object({ ...refusal, status: z.enum(['manual_quote_required', 'stale_context', 'service_area_verification_required']) }),
]);
