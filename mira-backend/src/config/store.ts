import type { PrismaClient } from '../generated/prisma/client.js';
import type { Store } from '../types/domain.js';
import { BusinessRepository } from '../modules/businesses/business.repository.js';
import { ServiceRepository } from '../modules/services/service.repository.js';
import { AppointmentRepository } from '../modules/appointments/appointment.repository.js';
import { CallRepository } from '../modules/calls/call.repository.js';
import { LeadRepository } from '../modules/leads/lead.repository.js';
export function createStore(db: PrismaClient): Store {
  const businesses = new BusinessRepository(db), services = new ServiceRepository(db), appointments = new AppointmentRepository(db);
  const calls = new CallRepository(db), leads = new LeadRepository(db);
  return {
    ping: async () => { await db.$queryRaw`SELECT 1`; }, business: id => businesses.byId(id), businessByAgent: id => businesses.byAgent(id),
    businessByNumber: number => businesses.byNumber(number),
    apiCredential: secretHash => db.businessApiKey.findUnique({ where: { secretHash }, select: { id: true, businessId: true, kind: true, revokedAt: true } }),
    callContext: (businessId, context, loaded) => calls.context(businessId, context, loaded),
    services: (id, versionId) => services.list(id, versionId), service: (businessId, id, versionId) => services.byId(businessId, id, versionId),
    attempt: (id, businessId) => appointments.attempt(id, businessId), appointment: (id, businessId) => appointments.appointment(id, businessId),
    callBookingAttempts: (businessId, callId) => appointments.callBookingAttempts(businessId, callId),
    prepare: (a, c) => appointments.prepare(a, c), markAttempt: (id, businessId, state, code) => appointments.mark(id, businessId, state, code),
    confirm: (a, queueSms) => appointments.confirm(a, queueSms), reservations: (businessId, id, range, exclude) => appointments.reservations(businessId, id, range, exclude),
    unresolved: businessId => appointments.unresolved(businessId), createLead: (input, fp, context, allowNew) => leads.create(input, fp, context, allowNew), recordWebhook: u => calls.record(u),
  };
}
