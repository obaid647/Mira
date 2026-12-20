import { validInputValue } from '../configuration/workbook.js';
import { invalid } from '../../utils/errors.js';
import type { Service } from '../../types/domain.js';
import type { Adjustment, QuoteField, Rate } from './pricing.policy.js';
import type { EstimateInputs, EstimateAssumption, FieldIssue } from './pricing.schema.js';

export type PricingScope = {
  service: Service;
  fields: (QuoteField & { collect: boolean })[];
  rates: Rate[];
  adjustments: Adjustment[];
};
export type ResolvedField = {
  field_id: string; value: string | boolean; unit?: string; origin: 'caller' | 'approved_default';
};
export type ResolvedInputs = { service_id: string; fields: ResolvedField[] }[];

export function typedValue(field: QuoteField, value: string) {
  if (field.input_type === 'boolean') return value === 'true';
  if (field.input_type === 'enum') return value;
  const [whole, fraction = ''] = value.split('.');
  const digits = fraction.replace(/0+$/, '');
  return BigInt(whole!).toString() + (digits ? '.' + digits : '');
}

export function validateInputs(scopes: PricingScope[], inputs: EstimateInputs) {
  const serviceInputs = new Map(inputs.map(row => [row.service_id, row.fields]));
  if (serviceInputs.size !== inputs.length || inputs.some(row => !scopes.some(scope => scope.service.id === row.service_id))) {
    throw invalid('Supply each verified service at most once using the current pricing requirements.');
  }
  const issues: FieldIssue[] = [];
  const assumptions: EstimateAssumption[] = [];
  const resolved: ResolvedInputs = [];
  const manual: string[] = [];
  for (const { service, fields } of scopes) {
    const provided = serviceInputs.get(service.id) ?? [];
    const providedById = new Map(provided.map(row => [row.field_id, row]));
    if (providedById.size !== provided.length || provided.some(row => !fields.some(field => field.field_id === row.field_id))) {
      throw invalid('Supply each approved pricing field at most once.');
    }
    const answers: ResolvedField[] = [];
    const groups = new Map<string, boolean>();
    for (const field of fields) {
      const input = providedById.get(field.field_id);
      const issue = (kind: FieldIssue['issue']) => issues.push({
        service_id: service.id, field_id: field.field_id, question: field.question, issue: kind, unit: field.unit,
        ...(field.allowed_values.length ? { allowed_values: field.allowed_values } : {}),
      });
      const useDefault = !input && field.approved_default !== undefined;
      const value = input ? input.value : useDefault ? typedValue(field, field.approved_default!) : undefined;
      if (value === undefined || value === null) {
        if (field.collect) issue('missing');
        continue;
      }
      if (input && input.unit !== field.unit) {
        issue('invalid_unit');
        continue;
      }
      const booleanField = field.input_type === 'boolean';
      if (booleanField !== (typeof value === 'boolean')) {
        issue('invalid_value');
        continue;
      }
      if (!validInputValue(field, String(value))) {
        const validOutsideBounds = !booleanField && validInputValue(
          { ...field, validation_min: undefined, validation_max: undefined }, String(value));
        if (field.input_type === 'enum' || validOutsideBounds) manual.push(service.id);
        else issue('invalid_value');
        continue;
      }
      const normalized = typedValue(field, String(value));
      if (field.required_value_for_estimate !== undefined
        && normalized !== typedValue(field, field.required_value_for_estimate)) manual.push(service.id);
      if (field.nonzero_group) {
        groups.set(field.nonzero_group, groups.get(field.nonzero_group) === true || normalized !== '0');
      }
      answers.push({ field_id: field.field_id, value: normalized, unit: field.unit,
        origin: useDefault ? 'approved_default' : 'caller' });
      if (useDefault) assumptions.push({ kind: 'approved_default', service_id: service.id,
        field_id: field.field_id, label: field.label, value: normalized, unit: field.unit });
    }
    if (issues.every(issue => issue.service_id !== service.id) && [...groups.values()].includes(false)) manual.push(service.id);
    resolved.push({ service_id: service.id, fields: answers });
  }
  return { issues, assumptions, resolved, manual: [...new Set(manual)] };
}
