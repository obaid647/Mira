import type { Service } from '../../types/domain.js';
import { serviceNotFound, serviceSummary, verifyServiceMatches } from './service.service.js';

export type ServiceSelection = { service_ids?: string[]; service_query?: string };

export function resolveScope(catalogue: Service[], selection: ServiceSelection) {
  const active = new Map(catalogue.filter(service => service.active).map(service => [service.id, service]));
  const match = selection.service_query
    ? verifyServiceMatches(selection.service_query, catalogue)
    : { status: 'supported' as const, matches: (selection.service_ids ?? []).map(id => {
      const service = active.get(id);
      if (!service) throw serviceNotFound();
      return serviceSummary(service);
    }), candidates: [], unresolved: [] };
  return { match, services: match.matches.map(({ service_id }) => active.get(service_id)!) };
}
