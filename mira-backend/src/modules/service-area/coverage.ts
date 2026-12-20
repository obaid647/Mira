import type { Business, Service, ServiceAreaRule } from '../../types/domain.js';

export const normalizePlace = (value: string) => value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
export const normalizePostal = (value: string) => value.normalize('NFKC').toUpperCase().replace(/[\s-]/g, '');

// Lowercase codes preserve the existing signed representation of abbreviated regions.
const canadianRegions = new Map([
  ['alberta', 'ab'], ['british columbia', 'bc'], ['manitoba', 'mb'], ['new brunswick', 'nb'],
  ['newfoundland and labrador', 'nl'], ['northwest territories', 'nt'], ['nova scotia', 'ns'],
  ['nunavut', 'nu'], ['ontario', 'on'], ['prince edward island', 'pe'], ['quebec', 'qc'],
  ['québec', 'qc'], ['saskatchewan', 'sk'], ['yukon', 'yt'],
]);

export interface ServiceLocation {
  country: string; region?: string; city?: string; postal_code?: string;
}

export function normalizeLocation(location: ServiceLocation) {
  const country = normalizePlace(location.country).toUpperCase();
  const region = normalizePlace(location.region ?? '');
  return {
    country, region: country === 'CA' ? canadianRegions.get(region) ?? region : region,
    city: normalizePlace(location.city ?? ''), postal_code: normalizePostal(location.postal_code ?? ''),
  };
}

type LocationField = 'region' | 'city' | 'postal_code';

type Candidate = { rule: ServiceAreaRule; missing: LocationField[]; prefixLength: number; placeFields: number };
function compare(a: Candidate, b: Candidate) {
  return Number(!!a.rule.service_ids.length) - Number(!!b.rule.service_ids.length)
    || a.prefixLength - b.prefixLength || a.placeFields - b.placeFields;
}

export function evaluateCoverage(rules: readonly ServiceAreaRule[], serviceId: string, input: ServiceLocation) {
  const location = normalizeLocation(input);
  const candidates = rules.flatMap((rule): Candidate[] => {
    const { country, region, city, postal_code: prefix } = normalizeLocation({ ...rule, postal_code: rule.postal_prefix });
    if (country !== location.country || (rule.service_ids.length && !rule.service_ids.includes(serviceId))) return [];
    if ((region && location.region && region !== location.region) || (city && location.city && city !== location.city)
      || (prefix && location.postal_code && !location.postal_code.startsWith(prefix) && !prefix.startsWith(location.postal_code))) return [];
    const missing: LocationField[] = [];
    if (region && !location.region) missing.push('region');
    if (city && !location.city) missing.push('city');
    if (prefix && !location.postal_code.startsWith(prefix)) missing.push('postal_code');
    return [{ rule, missing, prefixLength: prefix.length, placeFields: Number(!!region) + Number(!!city) }];
  }).sort((a, b) => compare(b, a));

  const certain = candidates.filter(candidate => !candidate.missing.length);
  const best = certain[0];
  const leading = best ? certain.filter(candidate => compare(candidate, best) === 0) : [];
  const uncertain = candidates.filter(candidate => candidate.missing.length
    && (!best || (compare(candidate, best) >= 0 && candidate.rule.supported !== best.rule.supported)));
  const missing_fields = [...new Set(uncertain.flatMap(candidate => candidate.missing))];
  const conflict = !!best && leading.some(candidate => candidate.rule.supported !== best.rule.supported);
  const status = conflict ? 'conflict' as const : missing_fields.length ? 'missing_location' as const
    : best?.rule.supported ? 'supported' as const : 'unsupported' as const;
  const sources = [...leading, ...uncertain].map(({ rule }) => ({ sheet: 'Service Areas' as const, area_id: rule.area_id, row: rule.sourceRow }));
  return { status, missing_fields, sources };
}

export function checkCoverage(business: Business, services: Service[], location?: ServiceLocation) {
  const areas = business.publication?.areas;
  if (!areas?.length || !services.length || services.some(service => !service.profile)) {
    return { status: 'unavailable' as const, sources: [] };
  }
  if (!location) return { status: 'missing_location' as const, missing_fields: ['country' as const], sources: [] };
  const results = services.map(service => evaluateCoverage(areas, service.profile!.externalId, location));
  const sources = results.flatMap(result => result.sources);
  if (results.some(result => result.status === 'conflict')) return { status: 'conflict' as const, sources };
  if (results.some(result => result.status === 'unsupported')) return { status: 'unsupported' as const, sources };
  const missing_fields = [...new Set(results.flatMap(result => result.missing_fields))];
  if (missing_fields.length) return { status: 'missing_location' as const, missing_fields, sources };
  return { status: 'supported' as const, sources };
}
