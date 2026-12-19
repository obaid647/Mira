import { createHmac } from 'node:crypto';
import { DateTime } from 'luxon';
import type { Prisma } from '../../generated/prisma/client.js';
import type { BookingLock, Business, CallContext, Service, Store } from '../../types/domain.js';
import { AppError } from '../../utils/errors.js';
import { fingerprint } from '../../utils/identity.js';
import { contextRequired, requirePublication } from '../configuration/configuration.policy.js';
import { evaluateCoverage, normalizeLocation } from '../service-area/coverage.js';
import { verifiedAreaExpiry } from '../service-area/service-area.service.js';
import { resolveServiceRequest } from '../services/service-request.js';
import type { ResolveServiceInput } from '../services/service-request.schema.js';
import { currencyScale } from './decimal.js';
import { calculatePrice } from './pricing.engine.js';
import { typedValue, validateInputs, type PricingScope } from './pricing.inputs.js';
import { selectRates, type PublishedPricing } from './pricing.policy.js';
import type { PricingBinding, PricingRepository } from './pricing.repository.js';
import { estimateAssumption, type AreaEvidence, type CalculateEstimateInput, type EstimateAssumption,
  type estimateResponse, type requirementsResponse } from './pricing.schema.js';
import { z } from 'zod';

const lifetime = 5 * 60 * 1000;
type PricingMetadata = ReturnType<typeof metadata>;
type RequirementsResponse = z.output<typeof requirementsResponse>;
type EstimateResponse = z.output<typeof estimateResponse>;
type WorkbookSource = { sheet: string; row?: number; key?: string };
const manual = (info: PricingMetadata, reason: string, serviceIds?: string[]) =>
  ({ ...info, status: 'manual_quote_required' as const, reason, service_ids: serviceIds });
const stale = (info: PricingMetadata, reason: string) => ({ ...info, status: 'stale_context' as const, reason });
const areaRequired = (info: PricingMetadata) =>
  ({ ...info, status: 'service_area_verification_required' as const, reason: 'verify_current_service_scope_and_location' });

function metadata(business: Business) {
  const { versionId, revision, pricing } = requirePublication(business);
  return { success: true as const, is_sample_data: business.isSampleData, configuration_version_id: versionId,
    publication_revision: revision, configuration_version: pricing?.label, workbook_sha256: pricing?.workbookSha256 };
}

function sameScope(left: string[], right: string[]) {
  return left.length === right.length && [...left].sort().every((id, index) => id === right[index]);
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

function coveredArea(business: Business, binding: PricingBinding, scope: Service[], evidence: AreaEvidence | undefined,
  secret: string | undefined, now: Date) {
  const publication = requirePublication(business);
  if (!publication.serviceAreaCheck) return { status: 'eligible' as const, fingerprint: null, expiry: Infinity, sources: [] };
  if (!evidence || scope.some(service => !service.profile)) return { status: 'verification_required' as const };
  const coverage = scope.map(service => evaluateCoverage(publication.areas, service.profile!.externalId, evidence.location));
  if (coverage.some(result => result.status === 'unsupported' || (result.status === 'ambiguous' && !result.missing_fields.length))) {
    return { status: 'staff_review' as const };
  }
  if (!secret || !evidence.area_token || coverage.some(result => result.status !== 'supported')) {
    return { status: 'verification_required' as const };
  }
  const expiry = verifiedAreaExpiry(evidence.area_token, secret, { businessId: business.id, callId: binding.retellCallId,
    versionId: binding.versionId, revision: binding.publicationRevision, serviceIds: scope.map(service => service.id), location: evidence.location }, now);
  if (!expiry) return { status: 'verification_required' as const };
  const location = pricingAreaFingerprint(secret,business.id,binding.retellCallId,evidence.location);
  return { status: 'eligible' as const, fingerprint: location, expiry, sources: coverage.flatMap(result => result.sources) };
}

function canonicalRequest(args: CalculateEstimateInput) {
  const inputs = args.inputs.map(service => ({ service_id: service.service_id,
    fields: [...service.fields].sort((a, b) => a.field_id.localeCompare(b.field_id)),
  })).sort((a, b) => a.service_id.localeCompare(b.service_id));
  return { inputs, fingerprint: fingerprint({ context: args.pricing_context_id, inputs }) };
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

  async resolveEstimateRequest(business: Business, call: CallContext, args: ResolveServiceInput) {
    const binding = this.binding(business, call);
    const info = metadata(business);
    const pricing = business.publication?.pricing;
    return this.withLock(business.id, async held => {
      const catalogue = await this.store.services(business.id, binding.versionId);
      const now = this.now();
      const { result, services } = resolveServiceRequest(business, call, args, catalogue, this.areaSecret, now);
      const finish = (pricing: RequirementsResponse) => ({ ...result, pricing });
      if (result.status === 'unavailable' || !pricing) {
        return finish({ ...info, status: 'configuration_unavailable', reason: 'pricing_configuration_unavailable' });
      }
      if (result.status === 'ambiguous') return finish({ ...info, status: 'ambiguous_service', reason: 'clarify_service_scope' });
      if (result.status !== 'supported') return finish({ ...info, status: 'unsupported_service', reason: 'verify_complete_service_scope' });
      const ids = services.map(service => service.id).sort();
      const disabled = services.filter(service => service.profile?.estimatesEnabled === false).map(service => service.id);
      if (!pricing.enabled || disabled.length) return finish({ ...info, status: 'estimates_disabled', reason: 'estimates_disabled',
        service_ids: pricing.enabled ? disabled : ids });
      const manualIds = services.filter(service => service.profile?.manualQuoteRequired).map(service => service.id);
      if (manualIds.length) return finish(manual(info, 'staff_assessment_required', manualIds));
      if (pricing.verificationRequired) return finish(manual(info, 'customer_verification_requires_staff', ids));
      if (!pricing.policy || !pricing.workbookSha256) {
        return finish({ ...info, status: 'pricing_configuration_conflict', reason: 'missing_approved_pricing_policy' });
      }
      const local = DateTime.fromJSDate(now, { zone: business.timezone });
      const date = local.toISODate()!;
      const scopes = scopedPricing(pricing, services, date);
      if (!scopes) return finish({ ...info, status: 'pricing_configuration_conflict', reason: 'missing_or_conflicting_rates_or_inputs' });
      const area = coveredArea(business, binding, services, result.coverage?.service_area ?? (args.location && { location: args.location }), this.areaSecret, now);
      if (area.status === 'staff_review') return finish(manual(info, 'service_area_requires_staff_assessment', ids));
      if (area.status === 'verification_required') return finish(areaRequired(info));
      return this.repository.transaction(binding, async session => {
        const expiresAt = new Date(Math.min(now.getTime() + lifetime, local.plus({ days: 1 }).startOf('day').toMillis(), area.expiry));
        const context = await session.createContext({ pricingDate: date, areaFingerprint: area.fingerprint, expiresAt, createdAt: now }, ids);
        held();
        return finish({ ...info, status: 'requirements_available', pricing_context_id: context.id, expires_at: expiresAt.toISOString(),
          sources: sourceRows(scopes, area.sources), services: scopes.map(({ service, fields }) => ({
            service_id: service.id, name: service.name, fields: fields.map(field => ({
              field_id: field.field_id, label: field.label, question: field.question, data_type: field.input_type,
              required: field.collect, integer_only: field.input_type === 'integer', unit: field.unit,
              min: field.validation_min, max: field.validation_max, allowed_values: field.allowed_values,
              approved_default: field.approved_default === undefined ? undefined : typedValue(field, field.approved_default),
            })),
          })),
        });
      });
    });
  }

  async estimate(business: Business, call: CallContext, args: CalculateEstimateInput): Promise<EstimateResponse> {
    const binding = this.binding(business, call);
    const info = metadata(business);
    const pricing = business.publication?.pricing;
    const ids = [...args.service_ids].sort();
    return this.withLock(business.id, async held => {
      const catalogue = await this.store.services(business.id, binding.versionId);
      return this.repository.transaction(binding, async session => {
        const context = await session.getContext(args.pricing_context_id);
        const now = this.now();
        const date = DateTime.fromJSDate(now, { zone: business.timezone }).toISODate();
        if (!context || context.versionId !== binding.versionId || context.publicationRevision !== binding.publicationRevision
          || context.expiresAt <= now || context.pricingDate !== date) return stale(info, 'refresh_pricing_requirements');
        if (!sameScope(context.services.map(service => service.serviceId), ids)) return stale(info, 'service_scope_changed');
        const services = catalogue.filter(service => ids.includes(service.id));
        if (services.length !== ids.length || !pricing?.enabled || !pricing.policy || !pricing.workbookSha256
          || pricing.verificationRequired || services.some(service => service.profile?.manualQuoteRequired || service.profile?.estimatesEnabled === false)) {
          return manual(info, 'pricing_or_eligibility_unavailable', ids);
        }
        const area = coveredArea(business, binding, services, args.service_area, this.areaSecret, now);
        if (area.status === 'staff_review') return manual(info, 'service_area_requires_staff_assessment', ids);
        if (area.status === 'verification_required') return areaRequired(info);
        if (area.fingerprint !== context.areaFingerprint) return stale(info, 'service_location_changed');
        const scopes = scopedPricing(pricing, services, context.pricingDate);
        if (!scopes) return manual(info, 'missing_or_conflicting_rates_or_inputs', ids);
        const canonical = canonicalRequest(args);
        const existing = await session.getEstimate(args.estimate_request_id);
        if (existing && existing.fingerprint !== canonical.fingerprint) {
          throw new AppError('IDEMPOTENCY_CONFLICT', 'Use a new estimate request identifier for changed inputs or scope.', 409);
        }
        if (existing) {
          held();
          return this.response(info, existing);
        }
        const validated = validateInputs(scopes, args.inputs);
        if (validated.manual.length) return manual(info, 'inputs_require_staff_assessment', validated.manual);
        if (validated.issues.length) return { ...info, status: 'missing_information', fields: validated.issues };
        const calculated = calculatePrice(pricing.policy, scopes, validated.resolved);
        if (!calculated) return manual(info, 'calculation_requires_staff_assessment', ids);
        const assumptions = [...validated.assumptions, ...materialsAssumptions(scopes)];
        const json = (value: object) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
        const estimate = await session.createEstimate({
          contextId: context.id, requestId: args.estimate_request_id, fingerprint: canonical.fingerprint, createdAt: now,
          rawInputs: json(canonical.inputs), resolvedInputs: json(validated.resolved), assumptions: json(assumptions),
          sources: json({ workbook_sha256: pricing.workbookSha256, configuration_version: pricing.label, rows: sourceRows(scopes, area.sources) }),
          policy: json({ ...pricing.policy, pricing_date: context.pricingDate, calculation_version: 1, audit: calculated.audit }),
          currency: pricing.policy.currency, taxStatus: pricing.policy.estimate_tax_policy,
          ...calculated.amounts,
        }, calculated.lines);
        held();
        return this.response(info, estimate);
      });
    });
  }

  private response(info: PricingMetadata, estimate: {
    id: string; currency: string; totalLow: { toFixed(scale: number): string }; totalHigh: { toFixed(scale: number): string };
    assumptions: unknown; taxStatus: string;
  }): EstimateResponse {
    const scale = currencyScale(estimate.currency);
    return { ...info, status: 'estimated', estimate_id: estimate.id, currency: estimate.currency,
      tax_status: z.enum(['included', 'excluded']).parse(estimate.taxStatus), total_low: estimate.totalLow.toFixed(scale), total_high: estimate.totalHigh.toFixed(scale),
      assumptions: z.array(estimateAssumption).parse(estimate.assumptions), non_binding: true, requires_staff_review: true };
  }
}

export function pricingAreaFingerprint(secret:string,businessId:string,callId:string,location:Parameters<typeof normalizeLocation>[0]) {
  return createHmac('sha256',secret).update(JSON.stringify(['mira-pricing-area-v1',businessId,callId,normalizeLocation(location)])).digest('hex');
}
