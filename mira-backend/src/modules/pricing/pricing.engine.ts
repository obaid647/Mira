import { currencyScale, Exact, formatMinorUnits } from './decimal.js';
import { typedValue, type PricingScope, type ResolvedInputs } from './pricing.inputs.js';
import type { Adjustment, PricingPolicy } from './pricing.policy.js';

const zero = Exact.of('0');
const one = Exact.of('1');
const hundred = Exact.of('100');
const moneyLimit = Exact.of('999999999999999999999999999999');
type Range = { low: Exact; high: Exact };
const empty: Range = { low: zero, high: zero };
const add = (left: Range, right: Range): Range => ({ low: left.low.plus(right.low), high: left.high.plus(right.high) });

function exactRange(low: string, high: string): Range {
  return { low: Exact.of(low), high: Exact.of(high) };
}

function safeRange(range: Range) {
  return range.low.compare(zero) >= 0 && range.low.compare(range.high) <= 0 && range.high.compare(moneyLimit) < 0;
}

function adjustmentAmount(adjustment: Adjustment, amount: Range): Range {
  const value = exactRange(adjustment.low_value, adjustment.high_value);
  return adjustment.adjustment_type === 'amount' ? value : {
    low: amount.low.times(value.low.dividedBy(hundred)), high: amount.high.times(value.high.dividedBy(hundred)),
  };
}

function auditRange(range: Range) {
  return { low: range.low.auditValue(), high: range.high.auditValue() };
}

type AppliedAdjustment = {
  id: string; order: number; type: Adjustment['adjustment_type']; stackable: boolean; source_row: number;
  low_value: string; high_value: string; delta: ReturnType<typeof auditRange>;
};

export function calculatePrice(policy: PricingPolicy, scopes: PricingScope[], resolved: ResolvedInputs) {
  const scale = currencyScale(policy.currency);
  const money = (value: bigint) => formatMinorUnits(value, scale);
  const rounded = ({ low, high }: Range) => ({ low: money(low.minorUnits(scale)), high: money(high.minorUnits(scale)) });
  const lines = [];
  let baseSubtotal = empty;
  let adjustedSubtotal = empty;
  for (const scope of scopes) {
    const inputs = new Map(resolved.find(row => row.service_id === scope.service.id)?.fields.map(field => [field.field_id, field.value]));
    const fields = new Map(scope.fields.map(field => [field.field_id, field]));
    const byRate = new Map<string, Adjustment[]>();
    const ordered = [...scope.adjustments].sort((left, right) => left.calculation_order - right.calculation_order);
    if (new Set(ordered.map(row => row.calculation_order)).size !== ordered.length) return null;
    for (const adjustment of ordered) {
      for (const rateId of adjustment.applies_to_rate_ids) {
        const applicable = byRate.get(rateId) ?? [];
        applicable.push(adjustment);
        byRate.set(rateId, applicable);
      }
    }
    for (const rate of scope.rates) {
      if (!['flat', 'per_unit', 'hourly'].includes(rate.pricing_method)) return null;
      const input = rate.quantity_field_id ? inputs.get(rate.quantity_field_id) : undefined;
      if (rate.pricing_method !== 'flat' && typeof input !== 'string') return null;
      const quantity = typeof input === 'string' ? Exact.of(input) : one;
      const approvedRate = exactRange(rate.low_rate, rate.high_rate);
      const base = { low: approvedRate.low.times(quantity), high: approvedRate.high.times(quantity) };
      if (!safeRange(base)) return null;
      let amount = base;
      const applied: AppliedAdjustment[] = [];
      for (const adjustment of byRate.get(rate.rate_id) ?? []) {
        const field = fields.get(adjustment.trigger_field_id);
        const answer = inputs.get(adjustment.trigger_field_id);
        if (adjustment.operator !== 'eq' || !['amount', 'percent'].includes(adjustment.adjustment_type)
          || !field || answer === undefined) return null;
        if (answer !== typedValue(field, adjustment.trigger_value)) continue;
        if (applied.some(previous => !previous.stackable) || (applied.length && !adjustment.stackable)) return null;
        const delta = adjustmentAmount(adjustment, amount);
        amount = add(amount, delta);
        if (!safeRange(amount)) return null;
        applied.push({ id: adjustment.adjustment_id, order: adjustment.calculation_order, type: adjustment.adjustment_type,
          stackable: adjustment.stackable, source_row: adjustment.sourceRow, low_value: adjustment.low_value,
          high_value: adjustment.high_value, delta: auditRange(delta) });
      }
      baseSubtotal = add(baseSubtotal, base);
      adjustedSubtotal = add(adjustedSubtotal, amount);
      const roundedBase = rounded(base);
      const roundedAmount = rounded(amount);
      lines.push({ serviceId: scope.service.id, rateId: rate.rate_id, lowRate: rate.low_rate, highRate: rate.high_rate,
        quantity: typeof input === 'string' ? input : null, unit: rate.unit ?? null,
        baseLow: roundedBase.low, baseHigh: roundedBase.high, amountLow: roundedAmount.low, amountHigh: roundedAmount.high,
        details: { service_name: scope.service.name, component: rate.component, component_key: rate.component_key,
          pricing_method: rate.pricing_method, quantity_field_id: rate.quantity_field_id ?? null, source_row: rate.sourceRow,
          materials_included: rate.materials_included ?? null, base: auditRange(base), amount: auditRange(amount), adjustments: applied } });
    }
  }
  if (!lines.length || !safeRange(baseSubtotal) || !safeRange(adjustedSubtotal)) return null;
  const minimum = Exact.of(policy.minimum_project_charge);
  const withMinimum = (amount: Exact) => amount.compare(minimum) < 0 ? minimum : amount;
  const charge = { low: withMinimum(adjustedSubtotal.low), high: withMinimum(adjustedSubtotal.high) };
  const minimumAdjustment = { low: charge.low.minus(adjustedSubtotal.low), high: charge.high.minus(adjustedSubtotal.high) };
  const taxFactor = one.plus(Exact.of(policy.estimate_tax_rate_percent).dividedBy(hundred));
  const included = policy.estimate_tax_policy === 'included';
  const net = included ? { low: charge.low.dividedBy(taxFactor), high: charge.high.dividedBy(taxFactor) } : charge;
  const gross = included ? charge : { low: charge.low.times(taxFactor), high: charge.high.times(taxFactor) };
  if (!safeRange(net) || !safeRange(gross)) return null;
  const taxLow = gross.low.minorUnits(scale) - net.low.minorUnits(scale);
  const taxHigh = gross.high.minorUnits(scale) - net.high.minorUnits(scale);
  if (taxLow < 0n || taxHigh < taxLow) return null;
  const netAmounts = rounded(net);
  const grossAmounts = rounded(gross);
  const baseAmounts = rounded(baseSubtotal);
  const adjustedAmounts = rounded(adjustedSubtotal);
  const minimumAmounts = rounded(minimumAdjustment);
  return {
    lines,
    amounts: {
      baseSubtotalLow: baseAmounts.low, baseSubtotalHigh: baseAmounts.high,
      adjustedSubtotalLow: adjustedAmounts.low, adjustedSubtotalHigh: adjustedAmounts.high,
      minimumAdjustmentLow: minimumAmounts.low, minimumAdjustmentHigh: minimumAmounts.high,
      netLow: netAmounts.low, netHigh: netAmounts.high, taxLow: money(taxLow), taxHigh: money(taxHigh),
      grossLow: grossAmounts.low, grossHigh: grossAmounts.high,
      totalLow: included ? grossAmounts.low : netAmounts.low, totalHigh: included ? grossAmounts.high : netAmounts.high,
    },
    audit: { base_subtotal: auditRange(baseSubtotal), adjusted_subtotal: auditRange(adjustedSubtotal),
      minimum_adjustment: auditRange(minimumAdjustment), net: auditRange(net), gross: auditRange(gross) },
  };
}
