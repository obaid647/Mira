import type { PrismaClient } from '../../generated/prisma/client.js';
import type { Business, CallContext, Store } from '../../types/domain.js';
import { confirmationEvidence } from '../appointments/confirmation.js';
import { digest } from '../appointments/verification.js';
import { directRequestId, requestConflict } from '../appointments/appointment.workflow.js';
import type { LeadInput, Outcome } from '../appointments/workflow.schema.js';
import { requireOfferedServices } from '../services/service.service.js';
import { recordConfirmedLead } from './lead.repository.js';
import { fingerprint } from '../../utils/identity.js';

export async function createLead(
  db: PrismaClient, store: Store, business: Business, context: CallContext, callLogId: string,
  input: LeadInput, now: Date, assertHeld: () => void, allowNew: boolean,
): Promise<Outcome> {
  const { request_id, ...args } = input;
  const requestId = directRequestId('CREATE_LEAD', request_id);
  const payloadFingerprint = fingerprint({ ...args, service_ids: args.service_ids && [...args.service_ids].sort() });
  const binding = { businessId: business.id, callLogId };
  const prior = await db.appointmentAction.findUnique({
    where: { businessId_callLogId_requestId: { ...binding, requestId } },
  });
  if (prior && prior.fingerprint !== payloadFingerprint) throw requestConflict();
  const phone = input.customer_phone;
  const grant = input.authorization ? await db.appointmentVerification.findFirst({
    where: { ...binding, authorization: input.authorization, authorizedUntil: { gt: now }, scopes: { has: 'lookup' },
      customer: { phoneNumber: phone } },
  }) : null;
  if ((input.authorization || prior?.grantId || !context.inboundPhone || context.callerNumber !== phone) && !grant) {
    return { status: 'verification_required' };
  }
  if (prior) {
    if (prior.grantId && grant?.id !== prior.grantId) return { status: 'verification_required' };
    return prior.outcome as Outcome;
  }
  if (!allowNew) return { status: 'stale_action' };
  const publication = business.publication!;
  if (!publication.leadCapture) return { status: 'policy_restriction', reason: 'capability_unavailable' };
  const services = input.service_ids?.length ? await requireOfferedServices(store, business, [...input.service_ids].sort()) : [];
  const description = input.problem_description.replace(/[?!.]+$/u, '');
  const details = [description, services.length ? services.map(service => service.name).join(' and ') : undefined,
    input.service_location, input.customer_name].filter(Boolean).join(', ');
  const question = 'Should I save a callback request about ' + details + ' on ' + phone + '?';
  const confirmed = confirmationEvidence(context, question);
  if (!confirmed) return { status: 'confirmation_required', question };
  const evidence = digest(confirmed);
  if (await db.appointmentAction.findFirst({ where: { ...binding, kind: 'CREATE_LEAD', evidence } })) throw requestConflict();
  return db.$transaction(async tx => {
    assertHeld();
    const lead = await recordConfirmedLead(tx, {
      ...binding, retellCallId: context.callId, callbackPhone: phone, customerName: input.customer_name,
      serviceLocation: input.service_location, description: input.problem_description, serviceIds: services.map(service => service.id),
      serviceNames: services.map(service => service.name), urgency: 'UNKNOWN', fingerprint: requestId, now,
    });
    const result = { status: 'lead_recorded' as const, lead_id: lead.id };
    assertHeld();
    await tx.appointmentAction.create({ data: {
      ...binding, requestId, kind: 'CREATE_LEAD', state: 'COMPLETED', fingerprint: payloadFingerprint, payload: {},
      versionId: publication.versionId, publicationRevision: publication.revision, grantId: grant?.id,
      outcome: result, evidence, expiresAt: now,
    } });
    return result;
  });
}
