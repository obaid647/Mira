import { DateTime } from 'luxon';
import type { Business, Store } from '../../types/domain.js';
import { AppError } from '../../utils/errors.js';
import { businessConfigSchema } from './business.schema.js';
import { publicationMetadata, requirePublication } from '../configuration/configuration.policy.js';
import { checkCoverage, normalizeLocation } from '../service-area/coverage.js';
import { estimatesAvailable } from '../pricing/pricing.policy.js';
import { estimateRequirements } from '../pricing/pricing.service.js';
import { resolveScope, type ServiceSelection } from '../services/service-scope.js';
import { serviceDetails, type serviceDetailFields } from '../services/service.service.js';
import type { ServiceLocation } from '../service-area/coverage.js';
import { searchBusinessKnowledge, type KnowledgeGap } from '../knowledge/knowledge.service.js';

export const businessFacts = ['hours', 'public_contact', 'timezone', 'appointment_types', 'coverage_summary'] as const;
export type BusinessFact = typeof businessFacts[number];

function contact(b: Business) {
  return { address: b.address || null, phone_number: b.phoneNumber || null, email: b.publication?.publicEmail ?? null };
}
export async function requireBusiness(store: Store, id: string): Promise<Business> {
  const business = await store.business(id);
  if (!business) throw new AppError('BUSINESS_NOT_FOUND', 'I could not find that business.', 404);
  if (!businessConfigSchema.safeParse(business).success) throw new AppError('BUSINESS_CONFIGURATION_ERROR', 'The business configuration needs attention.', 503);
  return business;
}
export async function businessInformation(store: Store, b: Business, now: () => Date, areaSecret?: string, pricingInstalled = false,
  customerVerification = false) {
  const publication = requirePublication(b);
  const localTime = DateTime.fromJSDate(now(), { zone: b.timezone });
  const areaAvailable = publication.serviceAreaCheck && publication.areas.length > 0;
  const [services, knowledgeSearch] = await Promise.all([
    store.services(b.id, publication.versionId),
    store.hasKnowledge(b.id, publication.versionId),
  ]);
  const bookableTypes=publication.appointmentTypes.filter(t=>b.calendarId && t.ai_bookable && t.staff_review_required===false
    && (!t.calendar_ref || t.calendar_ref===b.calendarId) && (t.purpose!=='direct'||publication.directBooking)
    && services.some(s=>s.active && s.profile?.appointmentTypeIds?.includes(t.appointment_type_id)));
  const publicContact = contact(b);
  const catalogue = services.filter(service => service.active);
  const canCheckArea = areaAvailable && !!areaSecret;
  type Requirements = NonNullable<ReturnType<typeof estimateRequirements>>;
  const listed: { service_id: string; name: string; estimate_questions?: Requirements['fields'];
    estimate_location_fields?: Requirements['estimate_location_fields'] }[] = [];
  let remaining = 8_000;
  for (const service of catalogue) {
    const requirements = pricingInstalled ? estimateRequirements(b, service, localTime.toJSDate(), canCheckArea) : undefined;
    const summary = { service_id: service.id, name: service.name,
      estimate_questions: requirements?.fields, estimate_location_fields: requirements?.estimate_location_fields };
    const bytes = Buffer.byteLength(JSON.stringify(summary)) + 1;
    if (listed.length >= 25 || bytes > remaining) break;
    listed.push(summary);
    remaining -= bytes;
  }
  return { ...publicationMetadata(b), name: b.name, ...publicContact,
    timezone: b.timezone, operating_hours: b.operatingHours, services: listed,
    service_count: catalogue.length, services_truncated: listed.length < catalogue.length,
    capabilities: {
      appointment_booking: bookableTypes.length > 0,
      direct_booking: bookableTypes.some(t => t.purpose === 'direct'),
      lead_capture: publication.leadCapture,
      estimates: pricingInstalled && estimatesAvailable(b, services, localTime.toISODate()!, canCheckArea),
      knowledge_search: knowledgeSearch, customer_verification: customerVerification,
      verification_required: publication.verificationRequired,
      service_area_check: publication.serviceAreaCheck,
    },
    current_local_time: localTime.toISO(),
    sources: [{ sheet: 'Business Info', key: 'business_name' }, { sheet: 'Business Info', key: 'timezone' },
      ...contactSources(publicContact),
      ...sheetSource('Business Hours', Object.keys(b.operatingHours).length), ...sheetSource('Service Areas', b.serviceArea.length)] };
}

const businessInfoKeys = (keys: string[]) => keys.map(key => ({ sheet: 'Business Info', key }));
const sheetSource = (sheet: string, count: number) => count ? [{ sheet }] : [];

function contactSources(values: ReturnType<typeof contact>) {
  return businessInfoKeys([...(values.address ? ['public_address'] : []), ...(values.phone_number ? ['public_phone'] : []),
    ...(values.email ? ['public_email'] : [])]);
}

export function businessFact(b: Business, fact: BusinessFact) {
  const publication = requirePublication(b);
  const publicContact = contact(b);
  const facts = {
    hours: { value: Object.keys(b.operatingHours).length ? b.operatingHours : null,
      sources: sheetSource('Business Hours', Object.keys(b.operatingHours).length) },
    public_contact: { value: Object.values(publicContact).some(Boolean) ? publicContact : null, sources: contactSources(publicContact) },
    timezone: { value: b.timezone, sources: businessInfoKeys(['timezone']) },
    appointment_types: { value: publication.appointmentTypes.length ? publication.appointmentTypes.map(type => ({
      appointment_type_id: type.appointment_type_id, name: type.name, purpose: type.purpose, location: type.location,
      duration_minutes: type.duration_minutes,
    })) : null,
      sources: publication.appointmentTypes.map(type => ({ sheet: 'Appointments', row: type.sourceRow })) },
    coverage_summary: { value: b.serviceArea.length ? b.serviceArea : null, sources: sheetSource('Service Areas', b.serviceArea.length) },
  };
  return { ...publicationMetadata(b), fact, status: facts[fact].value === null ? 'missing' : 'verified', ...facts[fact] };
}

type InformationRequest = ServiceSelection & {
  fact?: BusinessFact; question?: string; detail_field?: typeof serviceDetailFields[number] | 'all'; location?: ServiceLocation;
};

export async function businessDetails(store: Store, business: Business, args: InformationRequest, now: Date,
  pricingInstalled = false, areaAvailable = false) {
  const gaps: KnowledgeGap[] = [];
  if (args.fact) {
    const result = businessFact(business, args.fact);
    if (result.status === 'missing') gaps.push({ reason: 'missing', question_summary: args.fact });
    return { result, gaps };
  }
  const version = requirePublication(business);
  const selection = args.service_query || args.service_ids
    ? resolveScope(await store.services(business.id, version.versionId), args) : undefined;
  if (selection && selection.match.status !== 'supported') {
    for (const unresolved of selection.match.unresolved) {
      if (unresolved.reason !== 'ambiguous') gaps.push({ reason: 'unsupported', question_summary: unresolved.query });
    }
    return { result: { ...publicationMetadata(business), ...selection.match }, gaps };
  }
  const services = selection?.services ?? [];
  const answer = args.question ? await searchBusinessKnowledge(store, business, args.question, services.map(service => service.id)) : undefined;
  if (answer?.status === 'unavailable') gaps.push({ reason: 'unavailable', question_summary: args.question! });
  for (const item of answer?.results ?? []) {
    if (item.status !== 'verified') gaps.push({ reason: item.status, service_id: item.service_id ?? undefined, question_summary: args.question! });
  }
  const coverage = args.location ? checkCoverage(business, services, normalizeLocation(args.location)) : undefined;
  if (answer && !args.location && !args.detail_field) return { result: answer, gaps };
  const details = services.length && (args.detail_field || (!args.question && !args.location))
    ? serviceDetails(services, args.detail_field === 'all' ? undefined : args.detail_field) : undefined;
  if (args.detail_field) {
    for (const detail of details?.results ?? []) {
      if (detail.facts.some(fact => fact.value === null)) {
        gaps.push({ reason: 'missing', service_id: detail.service_id, question_summary: 'Approved service ' + args.detail_field });
      }
    }
  }
  const estimate_questions = pricingInstalled && !args.question && !args.location ? services.flatMap(service => {
    const requirements = estimateRequirements(business, service, now, areaAvailable && version.areas.length > 0);
    return requirements ? [{ service_id: service.id, ...requirements }] : [];
  }) : [];
  return {
    result: { ...publicationMetadata(business), ...selection?.match, coverage, knowledge: answer, details,
      estimate_questions,
    },
    gaps,
  };
}
