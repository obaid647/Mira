import { describe, expect, it } from 'vitest';
import { calculatePrice } from '../src/modules/pricing/pricing.engine.js';
import { validateInputs, type PricingScope } from '../src/modules/pricing/pricing.inputs.js';
import { selectRates, type Adjustment, type PricingPolicy, type QuoteField, type Rate } from '../src/modules/pricing/pricing.policy.js';
import { validateWorkbook, readWorkbook } from '../src/modules/configuration/workbook.js';
import { readOfficeArchive } from '../src/modules/configuration/office.js';
import { makeWorkbook } from './fixtures/configuration.js';
import { pricingRows, workbookMathCases } from './fixtures/pricing.js';

const policy: PricingPolicy = { currency: 'CAD', estimate_rounding: 'project_half_up',
  minimum_project_charge: '0', estimate_tax_policy: 'excluded', estimate_tax_rate_percent: '0' };
const field: PricingScope['fields'][number] = { field_id: 'qty', service_id: 'external', label: 'Quantity',
  sourceRow: 2, input_type: 'number', unit: 'item', required: true, collect: true, allowed_values: [],
  validation_min: '0', validation_max: '10000', question: 'What quantity is needed?' };
const rate: Rate = { rate_id: 'R1', service_id: 'external', sourceRow: 2, component: 'Labour', component_key: 'labour',
  pricing_method: 'per_unit', quantity_field_id: 'qty', unit: 'item', low_rate: '10', high_rate: '20', effective_from: '2026-01-01' };

function pricingScope(rates = [rate], fields = [field], adjustments: Adjustment[] = []): PricingScope {
  return { service: { id: 'service', businessId: 'business', name: 'Fixture Service', active: true, aliases: [],
    description: 'Service fixture', durationMinutes: null, emergencyEligible: false }, fields, rates, adjustments };
}

const answer = (value: string | boolean | null, unit: string | undefined = 'item') =>
  [{ service_id: 'service', fields: [{ field_id: 'qty', unit, value }] }];

describe('Exact estimate range', () => {
  it.each(workbookMathCases)('matches the independently verified workbook case $name', row => {
    const component = { ...rate, low_rate: row.low, high_rate: row.high } as Rate;
    if ('flat' in row) Object.assign(component, { pricing_method: 'flat', quantity_field_id: undefined, unit: undefined });
    const scope = pricingScope([component], 'flat' in row ? [] : [field]);
    const resolved = validateInputs([scope], 'flat' in row ? [] : answer(row.quantity)).resolved;
    const estimate = calculatePrice({ ...policy, minimum_project_charge: row.minimum, estimate_tax_rate_percent: row.tax }, [scope], resolved)!;
    expect([estimate.amounts.grossLow, estimate.amounts.grossHigh]).toEqual([...row.gross]);
    expect(estimate.amounts.totalLow).toBe(estimate.amounts.netLow);
    expect(estimate.amounts.totalHigh).toBe(estimate.amounts.netHigh);
  });

  it('combines fixed and hourly lines across services with inclusive tax and currency precision', () => {
    const hourly = pricingScope([{ ...rate, pricing_method: 'hourly', unit: 'hour', low_rate: '55.33', high_rate: '60.55' }],
      [{ ...field, unit: 'hour' }]);
    const fixed = pricingScope([{ ...rate, pricing_method: 'flat', quantity_field_id: undefined, unit: undefined, low_rate: '11.00', high_rate: '11.00' }], []);
    fixed.service.id = 'other-service';
    const scopes = [hourly, fixed];
    const result = calculatePrice({ ...policy, currency: 'JPY', estimate_tax_policy: 'included', estimate_tax_rate_percent: '10' },
      scopes, validateInputs(scopes, answer('2', 'hour')).resolved)!;
    expect(result.lines).toHaveLength(2);
    expect(result.amounts).toMatchObject({ totalLow: '122', totalHigh: '132', netLow: '111', netHigh: '120', taxLow: '11', taxHigh: '12' });
    expect(calculatePrice({ ...policy, currency: 'KWD' }, scopes, validateInputs(scopes, answer('2', 'hour')).resolved)?.amounts)
      .toMatchObject({ totalLow: '121.660', totalHigh: '132.100' });
  });

  const adjustment = (id: string, order: number, type: Adjustment['adjustment_type'], delta: string): Adjustment => ({
    adjustment_id: id, service_id: 'external', sourceRow: order + 1, trigger_field_id: 'qty', operator: 'eq', trigger_value: '2.00',
    adjustment_type: type, low_value: delta, high_value: delta, applies_to_rate_ids: ['R1'], calculation_order: order, stackable: true,
  });
  it('applies eligible ordered fees and percentage discounts to the running component', () => {
    const fee = adjustment('fee', 1, 'amount', '10');
    const discount = adjustment('discount', 2, 'percent', '-10');
    const scopes = [pricingScope([rate], [field], [discount, fee])];
    const resolved = validateInputs(scopes, answer('2')).resolved;
    const result = calculatePrice(policy, scopes, resolved)!;
    expect(result.amounts).toMatchObject({ baseSubtotalLow: '20.00', baseSubtotalHigh: '40.00', totalLow: '27.00', totalHigh: '45.00' });
    expect(result.lines[0]?.details.adjustments.map(row => row.id)).toEqual(['fee', 'discount']);
    expect(calculatePrice(policy, scopes, validateInputs(scopes, answer('3')).resolved)?.amounts.totalLow).toBe('30.00');
    fee.calculation_order = 3;
    expect(calculatePrice(policy, scopes, resolved)?.amounts.totalLow).toBe('28.00');
  });

  it('fails safely for conflicting stacking, duplicate order, invalid totals and unsupported rule types', () => {
    for (const adjustments of [
      [{ ...adjustment('exclusive', 1, 'amount', '5'), stackable: false }, adjustment('other', 2, 'amount', '5')],
      [adjustment('first', 1, 'amount', '5'), adjustment('second', 1, 'amount', '5')],
      [adjustment('negative', 1, 'amount', '-100')],
      [{ ...adjustment('unsupported', 1, 'amount', '5'), operator: 'other' } as unknown as Adjustment],
    ]) {
      const scopes = [pricingScope([rate], [field], adjustments)];
      expect(calculatePrice(policy, scopes, validateInputs(scopes, answer('2')).resolved)).toBeNull();
    }
  });

  it('requires exactly one applicable rate per component on a local date', () => {
    const previous = { ...rate, effective_to: '2026-02-01' };
    const next = { ...rate, rate_id: 'R2', effective_from: '2026-02-01' };
    const pricing = { label: 'test', enabled: true, verificationRequired: false, quoteInputs: [], adjustments: [], rates: [previous, next] };
    expect(selectRates(pricing, 'external', '2026-02-01')).toEqual([next]);
    expect(selectRates(pricing, 'external', '2025-12-31')).toBeNull();
    expect(selectRates({ ...pricing, rates: [rate, next] }, 'external', '2026-02-01')).toBeNull();
  });
});

describe('Approved quote input validation', () => {
  it.each([
    ['0', 'item', undefined], ['0.1', 'item', undefined], ['-1', 'item', 'invalid_value'],
    ['1', 'box', 'invalid_unit'], [null, 'item', 'missing'],
  ] as const)('validates %s using the configured unit %s', (value, unit, issue) => {
    const result = validateInputs([pricingScope()], answer(value, unit));
    expect(result.issues[0]?.issue).toBe(issue);
    if (value === '0') expect(calculatePrice(policy, [pricingScope()], result.resolved)?.amounts.totalHigh).toBe('0.00');
  });

  it.each([
    ['sq_ft_wall', 'square feet'], ['sq_ft_wall', 'ft²'], ['sq_m_surface', 'm^2'], ['hour', 'hours'],
  ])('resolves an approved label and matches %s to the equivalent unit %s', (unit, submittedUnit) => {
    const scope = pricingScope([{ ...rate, unit }], [{ ...field, label: 'Measured Quantity', unit }]);
    const result = validateInputs([scope], [{ fields: [{ field_id: 'measured-quantity', value: '4.50', unit: submittedUnit }] }]);
    expect(result.issues).toEqual([]);
    expect(result.resolved[0]?.fields).toEqual([{ field_id: 'qty', value: '4.5', unit, origin: 'caller' }]);
  });

  it.each(['m²', 'sq_ft_floor'])('requires correction for %s on a square-foot wall field', unit => {
    const scope = pricingScope([rate], [{ ...field, unit: 'sq_ft_wall' }]);
    const result = validateInputs([scope], answer('2', unit));
    expect(result.issues).toMatchObject([{ issue: 'invalid_unit', unit: 'sq_ft_wall', submitted_unit: unit, question: field.question }]);
    expect(result.resolved[0]?.fields).toEqual([]);
  });

  it('requires the exact identifier for a custom unit', () => {
    const scope = pricingScope([rate], [{ ...field, unit: 'box-2.5' }]);
    expect(validateInputs([scope], answer('2', 'box-2.5')).issues).toEqual([]);
    expect(validateInputs([scope], answer('2', 'box_2-5')).issues).toMatchObject([{ issue: 'invalid_unit' }]);
  });

  it('reports ambiguous and unknown labels and gives exact canonical IDs priority', () => {
    const scope = pricingScope([rate], [field, { ...field, field_id: 'other_qty', label: 'quantity', collect: false }]);
    const { issues } = validateInputs([scope], [{ fields: [
      { field_id: 'quantity', value: '2', unit: 'item' }, { field_id: 'invented?', value: '3', unit: 'item' },
    ] }]);
    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ issue: 'ambiguous_field', submitted_field_id: 'quantity', candidate_field_ids: ['qty', 'other_qty'] }),
      expect.objectContaining({ issue: 'unknown_field', submitted_field_id: 'invented?', input_index: 0, field_index: 1 }),
    ]));
    expect(validateInputs([scope], answer('2')).issues).toEqual([]);
  });

  it('accepts equivalent duplicates once and rejects conflicting duplicates across rows', () => {
    const scope = pricingScope([{ ...rate, unit: 'hour' }], [{ ...field, unit: 'hour' }]);
    const duplicate = (value: string) => ({ service_id: 'service', fields: [{ field_id: 'Quantity', value, unit: 'hr' }] });
    const equal = validateInputs([scope], [...answer('2', 'hour'), duplicate('2.00')]);
    expect(equal.issues).toEqual([]);
    expect(equal.resolved[0]?.fields).toHaveLength(1);
    const conflict = validateInputs([scope], [...answer('2', 'hour'), duplicate('3')]);
    expect(conflict.issues).toMatchObject([{ issue: 'duplicate_field', field_id: 'qty', submitted_fields: [
      { input_index: 0, field_index: 0 }, { input_index: 1, field_index: 0 },
    ] }]);
    expect(conflict.resolved[0]?.fields).toEqual([]);
  });

  it('routes a confirmed value outside the approved bounds to staff', () => {
    const result = validateInputs([pricingScope()], answer('10001'));
    expect(result.issues).toEqual([]);
    expect(result.manual).toEqual(['service']);
  });

  it('uses defaults only when omitted and requires a whole number for counts', () => {
    const scopes = [pricingScope([rate], [{ ...field, approved_default: '2', input_type: 'integer' }])];
    expect(validateInputs(scopes, []).assumptions).toMatchObject([{ field_id: 'qty', value: '2', kind: 'approved_default' }]);
    expect(validateInputs(scopes, answer(null)).issues).toMatchObject([{ field_id: 'qty', issue: 'missing', question: field.question }]);
    expect(validateInputs(scopes, answer('2.1')).issues).toMatchObject([{ field_id: 'qty', issue: 'invalid_value' }]);
  });

  it('validates pricing policy at import and confines workbook instructions and formulas to data', async () => {
    const rows = pricingRows('painting', 'version');
    const load = async () => validateWorkbook(readWorkbook(await readOfficeArchive(makeWorkbook(rows))));
    const imported = await load();
    expect(imported.diagnostics).toEqual([]);
    expect(imported.configuration?.business.estimate_rounding).toBe('project_half_up');
    expect(imported.configuration?.rates[0]?.notes).toContain('99999');
    rows['Business Info'] = rows['Business Info']!.filter(([key]) => key !== 'estimate_tax_rate_percent');
    const missing = await load();
    expect(missing.diagnostics).toContainEqual(expect.objectContaining({ source: 'Business Info', message: expect.stringMatching(/tax percentage/) }));
    rows['Business Info']!.push(['estimate_tax_rate_percent', '13']);
    rows.Pricing![1]![7] = '=99999';
    const formula = await load();
    expect(formula.diagnostics).toContainEqual(expect.objectContaining({ source: 'Pricing', message: expect.stringMatching(/Formulas/) }));
  });
});
