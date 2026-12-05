import type { Business, ServiceAreaRule } from '../../types/domain.js';

export const normalizePlace = (value: string) => value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
export const normalizePostal = (value: string) => value.normalize('NFKC').toUpperCase().replace(/[\s-]/g, '');

export function areaCheckAvailable(business: Business, secret: string | undefined): boolean {
  return !!(secret && business.publication?.serviceAreaCheck && business.publication.areas.some(area => area.supported));
}

export interface ServiceLocation {
  country: string; region?: string; city?: string; postal_code?: string;
}

export const normalizeLocation = (location: ServiceLocation) => ({
  country: location.country.toUpperCase(), region: normalizePlace(location.region ?? ''),
  city: normalizePlace(location.city ?? ''), postal_code: normalizePostal(location.postal_code ?? ''),
});

type LocationField = 'region' | 'city' | 'postal_code';

function compare(a: ServiceAreaRule, b: ServiceAreaRule) {
  return Number(!!a.service_ids.length) - Number(!!b.service_ids.length)
    || normalizePostal(a.postal_prefix ?? '').length - normalizePostal(b.postal_prefix ?? '').length
    || Number(!!a.region) + Number(!!a.city) - Number(!!b.region) - Number(!!b.city);
}

export function evaluateCoverage(rules: readonly ServiceAreaRule[], serviceId: string, input: ServiceLocation) {
  const location = normalizeLocation(input);
  const candidates = rules.flatMap(rule => {
    if (rule.country !== location.country || (rule.service_ids.length && !rule.service_ids.includes(serviceId))) return [];
    const region = normalizePlace(rule.region ?? ''), city = normalizePlace(rule.city ?? ''), prefix = normalizePostal(rule.postal_prefix ?? '');
    if ((region && location.region && region !== location.region) || (city && location.city && city !== location.city)
      || (prefix && location.postal_code && !location.postal_code.startsWith(prefix) && !prefix.startsWith(location.postal_code))) return [];
    const missing: LocationField[] = [];
    if (region && !location.region) missing.push('region');
    if (city && !location.city) missing.push('city');
    if (prefix && !location.postal_code.startsWith(prefix)) missing.push('postal_code');
    return [{ rule, missing }];
  }).sort((a, b) => compare(b.rule, a.rule));

  const certain = candidates.filter(candidate => !candidate.missing.length);
  const best = certain[0]?.rule;
  const leading = best ? certain.filter(candidate => compare(candidate.rule, best) === 0) : [];
  const uncertain = candidates.filter(({ rule, missing }) => missing.length
    && (!best || (compare(rule, best) >= 0 && rule.supported !== best.supported)));
  const missing_fields = [...new Set(uncertain.flatMap(candidate => candidate.missing))];
  const conflict = !!best && leading.some(candidate => candidate.rule.supported !== best.supported);
  const status = conflict || missing_fields.length ? 'ambiguous' : best?.supported ? 'supported' : 'unsupported';
  const sources = [...leading, ...uncertain].map(({ rule }) => ({ sheet: 'Service Areas' as const, area_id: rule.area_id, row: rule.sourceRow }));
  return { status, missing_fields, sources };
}
