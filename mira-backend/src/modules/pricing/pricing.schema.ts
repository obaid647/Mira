import { z } from 'zod';
import { serviceLocation } from '../service-area/service-area.schema.js';
import { exactlyOneSelection, serviceId, serviceSelectionConstraint, serviceSelectionFields } from '../services/service.schema.js';

const fieldId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/);
const submittedFieldId = z.string().trim().min(1).max(200);
const submittedUnit = z.string().trim().min(1).max(80);
const answerValue = z.union([z.string().trim().min(1).max(200), z.boolean()]);
const rawValue = answerValue.nullable();
const inputField = z.strictObject({
  field_id: submittedFieldId.describe('Copy the exact field ID from the approved pricing fields for this service.'),
  value: rawValue.describe('Copy the caller value. Send decimals as plain strings, booleans as booleans, and explicitly unknown values as null.'),
  unit: submittedUnit.optional()
    .describe('Use the approved unit ID when it matches the caller’s measurement. Otherwise preserve the caller’s unit wording.'),
});
export const calculateEstimateInput = z.strictObject({
  ...serviceSelectionFields,
  estimate_request_id: z.string().trim().min(1).max(128),
  inputs: z.array(z.strictObject({ service_id: serviceId.optional(), fields: z.array(inputField).max(100) })).max(8).default([]),
  location: serviceLocation.partial({ country: true }).optional(),
}).refine(exactlyOneSelection, 'Provide service IDs or one service query.').meta(serviceSelectionConstraint);
export type CalculateEstimateInput = z.output<typeof calculateEstimateInput>;
export type EstimateInputs = CalculateEstimateInput['inputs'];

export const estimateLocationField = z.enum(['country', 'region', 'city', 'postal_code']);
export const approvedEstimateField = z.object({
  field_id: fieldId, label: z.string(), question: z.string(), input_type: z.enum(['number', 'integer', 'boolean', 'enum']),
  unit: fieldId.optional(), allowed_values: z.array(z.string()), required: z.boolean(), has_approved_default: z.boolean(),
});
const approvedServiceFields = z.object({ service_id: serviceId, name: z.string(), fields: z.array(approvedEstimateField) });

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
const fieldPosition = z.object({ input_index: z.number().int().nonnegative(), field_index: z.number().int().nonnegative() });
const fieldIssue = z.discriminatedUnion('issue', [
  z.object({ service_id: serviceId, field_id: fieldId, question: z.string(), unit: fieldId.optional(),
    issue: z.enum(['missing', 'invalid_value', 'invalid_unit', 'duplicate_field']),
    allowed_values: z.array(z.string()).optional(), submitted_fields: z.array(fieldPosition).optional(),
    submitted_unit: submittedUnit.optional(),
  }),
  z.object({ service_id: serviceId, submitted_field_id: submittedFieldId, ...fieldPosition.shape,
    issue: z.enum(['unknown_field', 'ambiguous_field']), candidate_field_ids: z.array(fieldId).optional(),
  }),
  z.object({ service_id: serviceId.optional(), input_index: z.number().int().nonnegative(),
    issue: z.enum(['service_required', 'invalid_service']),
  }),
]);
export type FieldIssue = z.output<typeof fieldIssue>;
const recovery = {
  approved_fields: z.array(approvedServiceFields),
  accepted_inputs: z.array(z.object({ service_id: serviceId, fields: z.array(z.object({
    field_id: fieldId, value: answerValue, unit: fieldId.optional(),
  })) })),
};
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
  z.object({ ...metadata, ...recovery, status: z.literal('missing_information'), fields: z.array(fieldIssue).min(1) }),
  z.object({ ...metadata, ...recovery, status: z.literal('missing_location'), missing_fields: z.array(estimateLocationField).min(1), fields: z.array(fieldIssue) }),
  z.object({ ...metadata, status: z.literal('clarify_service'), matches: z.array(z.object({ service_id: serviceId, name: z.string() })),
    candidates: z.array(z.object({ service_id: serviceId, name: z.string(), offered: z.boolean() })),
    unresolved: z.array(z.object({ query: z.string(), reason: z.string() })) }),
  z.object({ ...refusal, status: z.enum(['manual_quote_required', 'unsupported_location', 'coverage_conflict', 'estimates_disabled']) }),
]);
