import type { Business, CallContext, Service } from '../../types/domain.js';
import { publicationMetadata, requirePublication } from '../configuration/configuration.policy.js';
import { verifyServiceArea } from '../service-area/service-area.service.js';
import { serviceDetails, serviceNotFound, serviceSummary, verifyServiceMatches } from './service.service.js';
import { invalid } from '../../utils/errors.js';
import { serviceIds } from './service.schema.js';
import type { ResolveServiceInput } from './service-request.schema.js';

export function resolveServiceRequest(business: Business, call: CallContext, args: ResolveServiceInput,
  catalogue: Service[], areaSecret: string | undefined, now: Date) {
  const publication = requirePublication(business);
  const active = new Map(catalogue.filter(service => service.active).map(service => [service.id, service]));
  const offered = (id: string) => {
    const service = active.get(id);
    if (!service) throw serviceNotFound();
    return service;
  };
  const match = args.service_query !== undefined
    ? verifyServiceMatches(args.service_query, catalogue)
    : { status: 'supported' as const, matches: args.service_ids!.map(id => serviceSummary(offered(id))), candidates: [], unresolved: [] };
  const services = match.matches.map(match => offered(match.service_id));

  const details = args.detail_field && services.length
    ? serviceDetails(services, args.detail_field === 'all' ? undefined : args.detail_field) : undefined;
  const needsCoverage = args.purpose === 'coverage'
    || (publication.serviceAreaCheck && (args.purpose === 'estimate' || args.purpose === 'booking'));
  if (args.purpose !== 'information' && match.status === 'supported'
    && !serviceIds.safeParse(services.map(service => service.id)).success) throw invalid('Reduce the service scope before continuing.');
  const coverage = needsCoverage && match.status === 'supported'
    ? verifyServiceArea(business, call, services, args.location, areaSecret, now) : undefined;

  return {
    result: { ...publicationMetadata(business), publication_revision: publication.revision, ...match, details, coverage },
    services,
  };
}
