import { validInputValue } from '../configuration/workbook.js';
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
type ScopedField = PricingScope['fields'][number];
type SubmittedField = EstimateInputs[number]['fields'][number];
type FieldPosition = { input_index: number; field_index: number };
type LocatedField = { input: SubmittedField; position: FieldPosition };
type CallerAnswer = { value: ResolvedField['value']; outsidePolicy?: boolean }
  | { issue: 'missing' | 'invalid_unit' | 'invalid_value' };

export function describePricingField(field: ScopedField) {
  return {
    field_id: field.field_id, label: field.label, question: field.question, input_type: field.input_type,
    unit: field.unit, allowed_values: field.allowed_values,
    required: field.collect, has_approved_default: field.approved_default !== undefined,
  };
}

export function typedValue(field: QuoteField, value: string) {
  if (field.input_type === 'boolean') return value === 'true';
  if (field.input_type === 'enum') return value;
  const [whole, fraction = ''] = value.split('.');
  const digits = fraction.replace(/0+$/, '');
  return BigInt(whole!).toString() + (digits ? '.' + digits : '');
}

const normalizeAlias = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[\s_.-]+/gu, ' ').trim();
const units = [
  { id: 'sq ft', aliases: ['sq ft', 'sqft', 'ft2', 'ft^2', 'square foot', 'square feet'] },
  { id: 'sq m', aliases: ['sq m', 'sqm', 'm2', 'm^2', 'square metre', 'square metres', 'square meter', 'square meters'] },
  { id: 'hour', aliases: ['hour', 'hours', 'hr', 'hrs', 'h'] },
  { id: 'minute', aliases: ['minute', 'minutes', 'min', 'mins'] },
  { id: 'foot', aliases: ['foot', 'feet', 'ft'] },
  { id: 'metre', aliases: ['metre', 'metres', 'meter', 'meters', 'm'] },
];

function sameUnit(submitted?: string, approved?: string) {
  if (submitted === approved) return true;
  if (submitted === undefined || approved === undefined) return false;
  const input = normalizeAlias(submitted);
  const canonical = normalizeAlias(approved);
  // A qualified area ID can accept the generic unit name after the field is resolved.
  // A different qualifier in the submitted unit can change the meaning of the quantity.
  return units.some(({ id, aliases }) => aliases.includes(input)
    && (aliases.includes(canonical) || (id.startsWith('sq ') && canonical.startsWith(id + ' '))));
}

function validateAnswer(field: ScopedField, value: SubmittedField['value'], unit?: string): CallerAnswer {
  if (value === null) return { issue: 'missing' };
  if (!sameUnit(unit, field.unit)) return { issue: 'invalid_unit' };
  if ((field.input_type === 'boolean') !== (typeof value === 'boolean')) return { issue: 'invalid_value' };
  const text = String(value);
  if (validInputValue(field, text)) return { value: typedValue(field, text) };
  if (field.input_type === 'enum' || validInputValue({ ...field, validation_min: undefined, validation_max: undefined }, text)) {
    return { value: typedValue(field, text), outsidePolicy: true };
  }
  return { issue: 'invalid_value' };
}

export function validateInputs(scopes: PricingScope[], inputs: EstimateInputs) {
  const issues: FieldIssue[] = [];
  const serviceInputs = new Map<string, LocatedField[]>(scopes.map(({ service }) => [service.id, []]));
  for (const [input_index, row] of inputs.entries()) {
    const id = row.service_id ?? (scopes.length === 1 ? scopes[0]!.service.id : undefined);
    const list = id ? serviceInputs.get(id) : undefined;
    if (!list) {
      issues.push({ issue: id ? 'invalid_service' : 'service_required', service_id: id, input_index });
      continue;
    }
    for (const [field_index, input] of row.fields.entries()) list.push({ input, position: { input_index, field_index } });
  }
  const assumptions: EstimateAssumption[] = [];
  const resolved: ResolvedInputs = [];
  const manual = new Set<string>();
  for (const { service, fields } of scopes) {
    const providedById = new Map<string, LocatedField[]>(fields.map(field => [field.field_id, []]));
    for (const entry of serviceInputs.get(service.id)!) {
      const exact = providedById.get(entry.input.field_id);
      if (exact) {
        exact.push(entry);
        continue;
      }
      const alias = normalizeAlias(entry.input.field_id);
      const matches = fields.filter(field => normalizeAlias(field.field_id) === alias || normalizeAlias(field.label) === alias);
      if (matches.length === 1) {
        providedById.get(matches[0]!.field_id)!.push(entry);
      } else {
        issues.push({ service_id: service.id, submitted_field_id: entry.input.field_id, ...entry.position,
          issue: matches.length ? 'ambiguous_field' : 'unknown_field',
          candidate_field_ids: matches.length ? matches.map(field => field.field_id) : undefined,
        });
      }
    }
    const answers: ResolvedField[] = [];
    const groups = new Map<string, boolean>();
    for (const field of fields) {
      const entries = providedById.get(field.field_id)!;
      const positions = entries.map(entry => entry.position);
      const issue = (kind: 'missing' | 'invalid_unit' | 'invalid_value' | 'duplicate_field', submittedUnit?: string) => issues.push({
        service_id: service.id, field_id: field.field_id, question: field.question, issue: kind, unit: field.unit,
        ...(field.allowed_values.length ? { allowed_values: field.allowed_values } : {}),
        submitted_fields: positions.length ? positions : undefined, submitted_unit: submittedUnit,
      });
      const input = entries[0]?.input;
      const useDefault = !input && field.approved_default !== undefined;
      const answer = input ? validateAnswer(field, input.value, input.unit)
        : validateAnswer(field, useDefault ? typedValue(field, field.approved_default!) : null, field.unit);
      if (entries.length > 1 && entries.slice(1).some(({ input: duplicate }) => {
        if ('issue' in answer) return true;
        const other = validateAnswer(field, duplicate.value, duplicate.unit);
        return 'issue' in other || answer.value !== other.value;
      })) {
        issue('duplicate_field');
        continue;
      }
      if ('issue' in answer) {
        if (answer.issue !== 'missing' || field.collect) issue(answer.issue, answer.issue === 'invalid_unit' ? input?.unit : undefined);
        continue;
      }
      if (answer.outsidePolicy) {
        manual.add(service.id);
        continue;
      }
      const normalized = answer.value;
      if (field.required_value_for_estimate !== undefined
        && normalized !== typedValue(field, field.required_value_for_estimate)) manual.add(service.id);
      if (field.nonzero_group) {
        groups.set(field.nonzero_group, groups.get(field.nonzero_group) === true || normalized !== '0');
      }
      answers.push({ field_id: field.field_id, value: normalized, unit: field.unit,
        origin: useDefault ? 'approved_default' : 'caller' });
      if (useDefault) assumptions.push({ kind: 'approved_default', service_id: service.id,
        field_id: field.field_id, label: field.label, value: normalized, unit: field.unit });
    }
    if (issues.every(issue => issue.service_id !== service.id) && [...groups.values()].includes(false)) manual.add(service.id);
    resolved.push({ service_id: service.id, fields: answers });
  }
  return { issues, assumptions, resolved, manual: [...manual] };
}
