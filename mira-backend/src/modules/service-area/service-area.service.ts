import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Business, CallContext, Service } from '../../types/domain.js';
import { requirePublication } from '../configuration/configuration.policy.js';
import { areaCheckAvailable, evaluateCoverage, normalizeLocation, type ServiceLocation } from './coverage.js';

const lifetimeMs = 5 * 60 * 1000;
export interface AreaBinding {
  businessId: string; callId: string; versionId: string; revision: number;
  serviceIds: readonly string[]; location: ServiceLocation;
}

function areaMac(secret: string, binding: AreaBinding, expires: number) {
  const location = normalizeLocation(binding.location);
  return createHmac('sha256', secret).update(JSON.stringify([
    'mira-area-v1', binding.businessId, binding.callId, binding.versionId, binding.revision,
    [...new Set(binding.serviceIds)].sort(), location.country, location.region, location.city, location.postal_code, expires,
  ])).digest();
}

function issueAreaToken(secret: string, binding: AreaBinding, now: Date) {
  const expires = now.getTime() + lifetimeMs;
  return { area_token: `v1.${expires}.${areaMac(secret, binding, expires).toString('base64url')}`,
    expires_at: new Date(expires).toISOString() };
}

export function verifiedAreaExpiry(token: string, secret: string, binding: AreaBinding, now: Date) {
  const match = /^v1\.(\d{13})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match) return null;
  const expires = Number(match[1]);
  const actual = Buffer.from(match[2]!, 'base64url');
  return expires > now.getTime() && actual.toString('base64url') === match[2]
    && timingSafeEqual(actual, areaMac(secret, binding, expires)) ? expires : null;
}

export function verifyAreaToken(token: string, secret: string, binding: AreaBinding, now: Date) {
  return verifiedAreaExpiry(token, secret, binding, now) !== null;
}

export function verifyServiceArea(business: Business, context: CallContext,
  services: Service[], location: ServiceLocation | undefined, secret: string | undefined, now: Date) {
  const publication = requirePublication(business);
  if (!secret || !areaCheckAvailable(business, secret) || services.some(service => !service.profile)) {
    return { status: 'unavailable' as const, results: [] };
  }
  if (!location) return { status: 'missing_location' as const, missing_fields: ['country' as const], results: [] };
  const results = services.map(service => ({ service_id: service.id,
    ...evaluateCoverage(publication.areas, service.profile!.externalId, location) }));
  if (results.some(result => result.status === 'ambiguous')) return { status: 'ambiguous' as const, missing_fields: [...new Set(results.flatMap(result => result.missing_fields))], results };
  if (results.some(result => result.status === 'unsupported')) return { status: 'unsupported' as const, results };
  const { area_token, expires_at } = issueAreaToken(secret, { businessId: business.id, callId: context.callId, versionId: publication.versionId,
    revision: publication.revision, serviceIds: services.map(service => service.id), location }, now);
  return { status: 'supported' as const, results, expires_at, service_area: { location, area_token } };
}
