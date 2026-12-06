import { z } from 'zod';
import type { Business, Service } from '../../types/domain.js';
import type { ImportedConfiguration } from '../configuration/workbook.js';

export type Rate = ImportedConfiguration['rates'][number];
export type QuoteField = ImportedConfiguration['quoteInputs'][number];
export type Adjustment = ImportedConfiguration['adjustments'][number];

const decimal = /^\d{1,12}(?:\.\d{1,8})?$/;
const currencies = new Set(Intl.supportedValuesOf('currency'));
const policySchema = z.object({
  currency: z.string().refine(value => currencies.has(value)),
  estimate_tax_policy: z.enum(['included', 'excluded']),
  estimate_tax_rate_percent: z.string().regex(decimal).refine(value => /^0*(?:\d{1,2}(?:\.\d+)?|100(?:\.0+)?)$/.test(value)),
  minimum_project_charge: z.string().regex(decimal),
  estimate_rounding: z.literal('project_half_up'),
});
export type PricingPolicy = z.output<typeof policySchema>;
export type PublishedPricing = {
  enabled: boolean; verificationRequired: boolean; label: string; workbookSha256?: string; policy?: PricingPolicy;
  rates: Rate[]; quoteInputs: QuoteField[]; adjustments: Adjustment[];
};

export function publishedPricing(config: ImportedConfiguration, label: string, workbookSha256?: string): PublishedPricing {
  const policy = policySchema.safeParse(config.business);
  return { enabled: config.business.estimates_enabled, verificationRequired: config.business.verification_required,
    label, workbookSha256, policy: policy.data, rates: config.rates, quoteInputs: config.quoteInputs,
    adjustments: config.adjustments };
}

export function estimatesAvailable(business: Business, services: readonly Service[], date: string, areaAvailable: boolean) {
  const pricing = business.publication?.pricing;
  return !!(pricing?.enabled && pricing.policy && pricing.workbookSha256 && !pricing.verificationRequired
    && (!business.publication?.serviceAreaCheck || areaAvailable)
    && services.some(service => service.active && service.profile && service.profile.estimatesEnabled !== false
      && !service.profile.manualQuoteRequired && selectRates(pricing, service.profile.externalId, date)?.length));
}

export function selectRates(pricing: PublishedPricing, externalId: string, date: string) {
  const components = new Map<string, Rate[]>();
  for (const rate of pricing.rates) {
    if (rate.service_id !== externalId) continue;
    const applicable = components.get(rate.component_key) ?? [];
    if (rate.effective_from <= date && (!rate.effective_to || date < rate.effective_to)) applicable.push(rate);
    components.set(rate.component_key, applicable);
  }
  if ([...components.values()].some(rates => rates.length !== 1)) return null;
  return [...components.values()].map(([rate]) => rate!).sort((a, b) => a.rate_id.localeCompare(b.rate_id));
}
