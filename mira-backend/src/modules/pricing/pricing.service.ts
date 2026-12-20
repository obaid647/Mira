import { createHmac } from 'node:crypto';
import { DateTime } from 'luxon';
import type { Prisma } from '../../generated/prisma/client.js';
import type { BookingLock, Business, CallContext, Service, Store } from '../../types/domain.js';
import { AppError } from '../../utils/errors.js';
import { fingerprint } from '../../utils/identity.js';
import { contextRequired, requirePublication } from '../configuration/configuration.policy.js';
import { checkCoverage, normalizeLocation } from '../service-area/coverage.js';
import { resolveScope } from '../services/service-scope.js';
import { serviceIds } from '../services/service.schema.js';
import { currencyScale } from './decimal.js';
import { calculatePrice } from './pricing.engine.js';
import { describePricingField, validateInputs, type PricingScope } from './pricing.inputs.js';
import { estimatesAvailable, selectRates, type PublishedPricing } from './pricing.policy.js';
import type { PricingBinding, PricingRepository } from './pricing.repository.js';
import { estimateAssumption, type CalculateEstimateInput, type EstimateAssumption, type estimateLocationField,
  type estimateResponse } from './pricing.schema.js';
import { z } from 'zod';

const lifetime = 5 * 60 * 1000;
type PricingMetadata = ReturnType<typeof metadata>;
type EstimateResponse = z.output<typeof estimateResponse>;
type WorkbookSource = { sheet: string; row?: number; key?: string };
const manual = (info: PricingMetadata, reason: string, serviceIds?: string[]) =>
  ({ ...info, status: 'manual_quote_required' as const, reason, service_ids: serviceIds });
function metadata(business: Business) {
  const { versionId, revision, pricing } = requirePublication(business);
  return { success: true as const, is_sample_data: business.isSampleData, configuration_version_id: versionId,
    publication_revision: revision, configuration_version: pricing?.label, workbook_sha256: pricing?.workbookSha256 };
}

function scopedPricing(pricing: PublishedPricing, services: Service[], date: string) {
  const scopes: PricingScope[] = [];
  for (const service of services) {
    if (!service.active || !service.profile) return null;
    const externalId = service.profile.externalId;
    const rates = selectRates(pricing, externalId, date);
    if (!rates?.length) return null;
    const activeRateIds = new Set(rates.map(rate => rate.rate_id));
    const adjustments = pricing.adjustments.filter(row => row.service_id === externalId
      && row.applies_to_rate_ids.some(id => activeRateIds.has(id))).sort((left, right) => left.calculation_order - right.calculation_order);
    if (new Set(adjustments.map(row => row.calculation_order)).size !== adjustments.length) return null;
    const needed = new Set([
      ...rates.flatMap(rate => rate.quantity_field_id ? [rate.quantity_field_id] : []),
      ...adjustments.map(adjustment => adjustment.trigger_field_id),
    ]);
    const fields = pricing.quoteInputs.filter(field => field.service_id === externalId)
      .map(field => ({ ...field, collect: field.required || needed.has(field.field_id) }));
    const byId = new Map(fields.map(field => [field.field_id, field]));
    if (byId.size !== fields.length || fields.length > 100 || [...needed].some(id => !byId.has(id))) return null;
    if (rates.some(rate => {
      if (rate.pricing_method === 'flat') return !!(rate.unit || rate.quantity_field_id);
      const field = byId.get(rate.quantity_field_id ?? '');
      return !field || !rate.unit || rate.unit !== field.unit || !['number', 'integer'].includes(field.input_type);
    })) return null;
    scopes.push({ service, rates, adjustments, fields });
  }
  return scopes;
}

function sourceRows(scopes: PricingScope[], areaSources: WorkbookSource[]) {
  const keys = ['currency', 'estimates_enabled', 'estimate_tax_policy', 'estimate_tax_rate_percent', 'estimate_rounding', 'minimum_project_charge'];
  const sources: WorkbookSource[] = [...keys.map(key => ({ sheet: 'Business Info', key })), ...areaSources];
  for (const scope of scopes) {
    sources.push({ sheet: 'Services', row: scope.service.profile!.sourceRow });
    sources.push(...scope.fields.map(row => ({ sheet: 'Quote Inputs', row: row.sourceRow })));
    sources.push(...scope.rates.map(row => ({ sheet: 'Pricing', row: row.sourceRow })));
    sources.push(...scope.adjustments.map(row => ({ sheet: 'Adjustments', row: row.sourceRow })));
  }
  return [...new Map(sources.map(source => [JSON.stringify(source), source])).values()];
}

function materialsAssumptions(scopes: PricingScope[]): EstimateAssumption[] {
  return scopes.flatMap(({ service, rates }) => {
    const values = new Set(rates.map(rate => rate.materials_included));
    const [included] = values;
    return values.size === 1 && included !== undefined
      ? [{ kind: 'materials_included' as const, service_id: service.id, included }] : [];
  });
}

export function estimateRequirements(business: Business, service: Service, now: Date, areaAvailable: boolean) {
  const publication = business.publication;
  const date = DateTime.fromJSDate(now, { zone: business.timezone }).toISODate()!;
  if (!publication?.pricing || !estimatesAvailable(business, [service], date, areaAvailable)) return;
  const scope = scopedPricing(publication.pricing, [service], date)?.[0];
  if (!scope) return;
  const estimate_location_fields: z.output<typeof estimateLocationField>[] = [];
  if (publication.serviceAreaCheck) {
    const rules = publication.areas.filter(rule => rule.supported
      && (!rule.service_ids.length || rule.service_ids.includes(service.profile!.externalId)));
    estimate_location_fields.push('country');
    if (rules.length) {
      if (rules.every(rule => rule.region)) estimate_location_fields.push('region');
      if (rules.every(rule => rule.city)) estimate_location_fields.push('city');
      if (rules.every(rule => rule.postal_prefix)) estimate_location_fields.push('postal_code');
    }
  }
  return { fields: scope.fields.map(describePricingField), estimate_location_fields };
}

export class PricingService {
  constructor(private store: Store, private repository: PricingRepository, private lock: BookingLock,
    private now: () => Date, private areaSecret?: string) {}

  private binding(business: Business, call: CallContext): PricingBinding {
    const { versionId, revision } = requirePublication(business);
    if (call.configurationVersionId !== versionId || call.publicationRevision !== revision) throw contextRequired();
    return { businessId: business.id, versionId, publicationRevision: revision, retellCallId: call.callId, agentId: call.agentId };
  }

  private async withLock<T>(businessId: string, operation: (held: () => void) => Promise<T>) {
    try {
      return await this.lock.withBusinessLock(businessId, operation);
    } catch (error) {
      if (error instanceof AppError && ['BOOKING_FAILED', 'BOOKING_IN_PROGRESS', 'BOOKING_RECONCILIATION_REQUIRED'].includes(error.code)) {
        throw new AppError('PRICING_UNAVAILABLE', 'Pricing is temporarily unavailable. Retry the same request or offer staff assistance.', 503);
      }
      if (error instanceof AppError) throw error;
      throw new AppError('PRICING_FAILED', 'I could not complete the estimate. Retry the same request or offer staff assistance.', 500);
    }
  }

  async estimate(business: Business, call: CallContext, args: CalculateEstimateInput): Promise<EstimateResponse> {
    const binding = this.binding(business, call);
    const info = metadata(business);
    const pricing = business.publication?.pricing;
    const location = args.location?.country ? normalizeLocation({ ...args.location, country: args.location.country }) : undefined;
    const identity = fingerprint({
      service_ids: args.service_ids && [...args.service_ids].sort(), service_query: args.service_query, location: location ?? args.location,
      inputs: args.inputs.map(row => ({ ...row, fields: [...row.fields].sort((a, b) => a.field_id.localeCompare(b.field_id)) }))
        .sort((a, b) => (a.service_id ?? '').localeCompare(b.service_id ?? '')),
    });
    return this.withLock(business.id, async held => {
      const catalogue = await this.store.services(business.id, binding.versionId);
      return this.repository.transaction(binding, async session => {
        const existing = await session.getEstimate(args.estimate_request_id);
        if (existing) {
          if (existing.fingerprint !== identity) throw new AppError('IDEMPOTENCY_CONFLICT', 'Use a new estimate request ID for changed details.', 409);
          held();
          const sources = z.object({ configuration_version: z.string(), workbook_sha256: z.string() }).parse(existing.sources);
          return this.response({ ...info, ...sources, configuration_version_id: existing.versionId,
            publication_revision: existing.publicationRevision }, existing, existing.context.services.map(service => service.serviceId));
        }
        const { match, services } = resolveScope(catalogue, args);
        const parsed = serviceIds.safeParse(services.map(service => service.id));
        if (match.status !== 'supported' || !parsed.success) {
          return { ...info, ...match, status: 'clarify_service' };
        }
        const ids = parsed.data.sort();
        if (!pricing?.enabled || services.some(service => service.profile?.estimatesEnabled === false)) {
          return { ...info, status: 'estimates_disabled', reason: 'estimates_disabled', service_ids: ids };
        }
        if (!pricing.policy || !pricing.workbookSha256 || pricing.verificationRequired
          || services.some(service => service.profile?.manualQuoteRequired)) return manual(info, 'staff_assessment_required', ids);
        const now = this.now();
        const local = DateTime.fromJSDate(now, { zone: business.timezone });
        const date = local.toISODate()!;
        const area = business.publication?.serviceAreaCheck ? checkCoverage(business, services, location) : undefined;
        if (area?.status === 'conflict') return { ...info, status: 'coverage_conflict', reason: 'conflicting_coverage_rules' };
        if (area?.status === 'unsupported') return { ...info, status: 'unsupported_location', reason: 'outside_service_area' };
        if (area?.status === 'unavailable' || (area && !this.areaSecret)) return manual(info, 'coverage_unavailable', ids);
        const scopes = scopedPricing(pricing, services, date);
        if (!scopes) return manual(info, 'missing_or_conflicting_rates_or_inputs', ids);
        const validated = validateInputs(scopes, args.inputs);
        if (validated.manual.length) return manual(info, 'inputs_require_staff_assessment', validated.manual);
        if (area?.status === 'missing_location' || validated.issues.length) {
          const feedback = {
            ...info, fields: validated.issues,
            approved_fields: scopes.map(scope => ({ service_id: scope.service.id, name: scope.service.name,
              fields: scope.fields.map(describePricingField) })),
            accepted_inputs: validated.resolved.map(row => ({ service_id: row.service_id,
              fields: row.fields.filter(field => field.origin === 'caller').map(({ field_id, value, unit }) => ({ field_id, value, unit })),
            })).filter(row => row.fields.length),
          };
          return area?.status === 'missing_location'
            ? { ...feedback, status: 'missing_location', missing_fields: area.missing_fields }
            : { ...feedback, status: 'missing_information' };
        }
        const areaFingerprint = area && location ? pricingAreaFingerprint(this.areaSecret!, business.id, call.callId, location) : null;
        const calculated = calculatePrice(pricing.policy, scopes, validated.resolved);
        if (!calculated) return manual(info, 'calculation_requires_staff_assessment', ids);
        const assumptions = [...validated.assumptions, ...materialsAssumptions(scopes)];
        const sources = sourceRows(scopes, area?.sources ?? []);
        const expiresAt = new Date(Math.min(+now + lifetime, local.plus({ days: 1 }).startOf('day').toMillis()));
        const json = (value: object) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
        held();
        const context = await session.createContext({ pricingDate: date, areaFingerprint, expiresAt, createdAt: now }, ids);
        const estimate = await session.createEstimate({
          contextId: context.id, requestId: args.estimate_request_id, fingerprint: identity, createdAt: now,
          rawInputs: json(args.inputs.map(row => ({ ...row, service_id: row.service_id ?? ids[0]! }))),
          resolvedInputs: json(validated.resolved), assumptions: json(assumptions),
          sources: json({ workbook_sha256: pricing.workbookSha256, configuration_version: pricing.label, rows: sources }),
          policy: json({ ...pricing.policy, pricing_date: date, calculation_version: 1, audit: calculated.audit }),
          currency: pricing.policy.currency, taxStatus: pricing.policy.estimate_tax_policy,
          ...calculated.amounts,
        }, calculated.lines);
        held();
        return this.response(info, estimate, ids);
      });
    });
  }

  private response(info: PricingMetadata, estimate: {
    id: string; currency: string; totalLow: { toFixed(scale: number): string }; totalHigh: { toFixed(scale: number): string };
    assumptions: unknown; taxStatus: string;
  }, service_ids: string[]): EstimateResponse {
    const scale = currencyScale(estimate.currency);
    return { ...info, status: 'estimated', estimate_id: estimate.id, service_ids, currency: estimate.currency,
      tax_status: z.enum(['included', 'excluded']).parse(estimate.taxStatus), total_low: estimate.totalLow.toFixed(scale), total_high: estimate.totalHigh.toFixed(scale),
      assumptions: z.array(estimateAssumption).parse(estimate.assumptions), non_binding: true, requires_staff_review: true };
  }
}

export function pricingAreaFingerprint(secret:string,businessId:string,callId:string,location:Parameters<typeof normalizeLocation>[0]) {
  return createHmac('sha256',secret).update(JSON.stringify(['mira-pricing-area-v1',businessId,callId,normalizeLocation(location)])).digest('hex');
}
