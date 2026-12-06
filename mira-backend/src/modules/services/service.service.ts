import type { Business, Service, Store } from '../../types/domain.js';
import { AppError } from '../../utils/errors.js';
import { requireBusiness } from '../businesses/business.service.js';
import { matchServiceRequests } from './service.matcher.js';
import { publicationMetadata, requirePublication } from '../configuration/configuration.policy.js';

export const serviceDetailFields = ['description', 'inclusions', 'exclusions', 'restrictions'] as const;
export type ServiceDetailField = typeof serviceDetailFields[number];

function sources(service: Service) {
  return service.profile ? [{ sheet: 'Services' as const, row: service.profile.sourceRow }] : [];
}

function serviceSummary(service: Service) {
  return { service_id: service.id, name: service.name, description: service.description,
    duration_minutes: service.durationMinutes, emergency_eligible: service.emergencyEligible, sources: sources(service) };
}

function serviceNotFound() {
  return new AppError('SERVICE_NOT_FOUND', 'I could not verify that service.', 404);
}

export async function requireOfferedServices(store: Store, business: Business, ids: readonly string[]) {
  const { versionId } = requirePublication(business);
  return Promise.all(ids.map(async id => {
    const service = await store.service(business.id, id, versionId);
    if (!service?.active) throw serviceNotFound();
    return service;
  }));
}
export type BookableService = Service & { durationMinutes: number };
export async function requireService(store: Store, businessId: string, id: string, versionId?: string): Promise<BookableService> {
  const service = await store.service(businessId, id, versionId);
  if (!service?.active) throw serviceNotFound();
  const { durationMinutes } = service;
  if (durationMinutes === null) throw new AppError('CAPABILITY_UNAVAILABLE', 'Direct booking is unavailable for this service.', 409);
  if (!Number.isInteger(durationMinutes) || durationMinutes < 1) throw new AppError('BUSINESS_CONFIGURATION_ERROR', 'The service configuration needs attention.', 503);
  return { ...service, durationMinutes };
}
export async function verifyService(store: Store, business: Business | string, query: string) {
  const b = typeof business === 'string' ? await requireBusiness(store, business) : business;
  const metadata = publicationMetadata(b);
  const catalogue = await store.services(b.id, metadata.configuration_version_id);
  return { ...metadata, ...verifyServiceMatches(query, catalogue) };
}

export function verifyServiceMatches(query: string, catalogue: Service[]) {
  if (!catalogue.length) return { status: 'unavailable' as const, matches: [], candidates: [], unresolved: [] };
  const request = matchServiceRequests(query, catalogue);
  const matches = new Map<string, ReturnType<typeof serviceSummary>>();
  const candidates = new Map<string, { service_id: string; name: string; offered: boolean }>();
  const unresolved = [];
  for (const part of request.parts) {
    const [only] = part.candidates;
    if (!request.alternatives && part.candidates.length === 1 && only?.active) {
      matches.set(only.id, serviceSummary(only));
      continue;
    }
    const reason = request.alternatives || part.candidates.length > 1 ? 'ambiguous' : only ? 'not_offered' : 'unmatched';
    unresolved.push({ query: part.query, reason });
    if (reason === 'ambiguous') for (const service of part.candidates) {
      candidates.set(service.id, { service_id: service.id, name: service.name, offered: service.active });
    }
  }
  const status = unresolved.some(part => part.reason === 'ambiguous') ? 'ambiguous'
    : matches.size ? unresolved.length ? 'partial' : 'supported' : 'unsupported';
  return { status, matches: [...matches.values()], candidates: [...candidates.values()], unresolved };
}

export async function serviceDetails(store: Store, business: Business, ids: readonly string[], field?: ServiceDetailField) {
  const metadata = publicationMetadata(business);
  const services = await requireOfferedServices(store, business, ids);
  const details = services.map(service => {
    const values = { description: service.description, inclusions: service.profile?.inclusions,
      exclusions: service.profile?.exclusions, restrictions: service.profile?.restrictions };
    const facts = (field ? [field] : serviceDetailFields).map(key => ({ field: key, value: values[key] || null }));
    return { service_id: service.id, name: service.name, status: facts.some(fact => fact.value) ? 'verified' : 'missing',
      facts, sources: sources(service) };
  });
  return { ...metadata, status: details.some(detail => detail.status === 'verified') ? 'verified' : 'missing', details };
}
