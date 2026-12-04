import type { Business, Service, Store } from '../../types/domain.js';
import { AppError } from '../../utils/errors.js';
import { requireBusiness } from '../businesses/business.service.js';
import { matchServices } from './service.matcher.js';

export type ServiceCandidate = Pick<Service, 'id' | 'name' | 'description' | 'active'>;
export type ServiceVerification = {
  success: true; is_sample_data: boolean; candidates: ServiceCandidate[];
} & ({
  service_found: true; match_status: 'supported';
  service: { id: string; name: string; duration_minutes: number | null; emergency_eligible: boolean };
} | {
  service_found: false; match_status: 'unknown' | 'ambiguous' | 'unsupported'; service: null;
});
export type BookableService = Service & { durationMinutes: number };
export async function requireService(store: Store, businessId: string, id: string, versionId?: string): Promise<BookableService> {
  const service = await store.service(businessId, id, versionId);
  if (!service?.active) throw new AppError('SERVICE_NOT_FOUND', 'I could not verify that service.', 404);
  const { durationMinutes } = service;
  if (durationMinutes === null) throw new AppError('CAPABILITY_UNAVAILABLE', 'Direct booking is unavailable for this service.', 409);
  if (!Number.isInteger(durationMinutes) || durationMinutes < 1) throw new AppError('BUSINESS_CONFIGURATION_ERROR', 'The service configuration needs attention.', 503);
  return { ...service, durationMinutes };
}
export async function verifyService(store: Store, business: Business | string, query: string): Promise<ServiceVerification> {
  const b = typeof business === 'string' ? await requireBusiness(store, business) : business;
  const all = await store.services(b.id, b.publication?.versionId);
  const matches = matchServices(query, all);
  if (matches.length !== 1) return { success: true, service_found: false, match_status: matches.length ? 'ambiguous' : 'unknown', service: null,
    candidates: matches.map(({ id, name, description, active }) => ({ id, name, description, active })), is_sample_data: b.isSampleData };
  const service = matches[0]!;
  if (!service.active) return { success: true, service_found: false, match_status: 'unsupported', service: null, candidates: [], is_sample_data: b.isSampleData };
  return { success: true, service_found: true, match_status: 'supported', service: { id: service.id, name: service.name,
    duration_minutes: service.durationMinutes, emergency_eligible: service.emergencyEligible }, candidates: [], is_sample_data: b.isSampleData };
}
