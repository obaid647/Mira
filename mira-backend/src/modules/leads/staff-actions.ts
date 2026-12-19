import { z } from 'zod';
import type { AppointmentAction, Prisma, PrismaClient } from '../../generated/prisma/client.js';
import type { Business, CallContext, Store } from '../../types/domain.js';
import { invalid } from '../../utils/errors.js';
import { digest } from '../appointments/verification.js';
import { checkPreparedTranscript, evaluatePreparedConfirmation, preparedTranscriptDigest, type ReportConfirmationFailure } from '../appointments/prepared-confirmation.js';
import { staffActionKinds, staffReasons, type Outcome, type PrepareInput } from '../appointments/workflow.schema.js';
import { requirePublication } from '../configuration/configuration.policy.js';
import { requireOfferedServices } from '../services/service.service.js';
import { recordConfirmedLead } from './lead.repository.js';

type Kind = typeof staffActionKinds[number];
export function isStaffAction(kind: string): kind is Kind {
  return (staffActionKinds as readonly string[]).includes(kind);
}
const payloadSchema = z.object({
  callbackPhone: z.string().optional(), customerName: z.string().optional(), description: z.string(),
  serviceLocation: z.string().optional(), reason: z.enum(staffReasons).optional(),
  serviceIds: z.array(z.string()), serviceNames: z.array(z.string()),
  leadId: z.uuid().optional(), estimateId: z.uuid().optional(), appointmentId: z.uuid().optional(),
  urgency: z.enum(['UNKNOWN', 'ROUTINE', 'URGENT']),
});

export async function verifiedContact(db: PrismaClient, businessId: string, callLogId: string, now: Date, authorization?: string) {
  if (!authorization) return null;
  return db.appointmentVerification.findFirst({
    where: { businessId, callLogId, authorization, authorizedUntil: { gt: now }, scopes: { has: 'lookup' }, customerId: { not: null } },
    include: { customer: { select: { phoneNumber: true } } },
  });
}

export class StaffActions {
  constructor(private db: PrismaClient, private store: Store, private business: Business, private context: CallContext,
    private callLogId: string, private now: () => Date, private assertHeld: () => void, private smsEnabled: boolean,
    private reportConfirmationFailure?: ReportConfirmationFailure) {}

  private binding() { return { businessId: this.business.id, callLogId: this.callLogId }; }
  private enabled(kind: Kind) {
    return kind === 'CREATE_LEAD' ? this.business.publication?.leadCapture : this.business.publication?.communications?.staffFollowUp;
  }
  async find(id: string) {
    const a = await this.db.appointmentAction.findFirst({ where: { ...this.binding(), id, kind: { in: [...staffActionKinds] } } });
    return a;
  }
  async view(a: AppointmentAction): Promise<Outcome> {
    if (a.state === 'WITHDRAWN') return { status: 'withdrawn' };
    if (a.state === 'PREPARED') {
      if (a.publicationRevision !== this.business.publication?.revision) return { status: 'stale_action' };
      if (a.expiresAt <= this.now()) return { status: 'action_expired' };
      return { status: 'confirmation_required', action_token: a.id, question: a.question, expires_at: a.expiresAt.toISOString() };
    }
    const result = a.outcome as { lead_id?: string; followup_id?: string } | null;
    if (result?.lead_id) return { status: 'lead_recorded', lead_id: result.lead_id };
    if (!result?.followup_id) return { status: 'stale_action' };
    const row = await this.db.staffFollowUp.findFirstOrThrow({
      where: { ...this.binding(), id: result.followup_id },
      include: { notifications: { select: { id: true, state: true }, orderBy: { id: 'asc' } } },
    });
    const queued = row.notifications.some(v => ['PENDING', 'SCHEDULED', 'CLAIMED'].includes(v.state));
    const callbackWithin = this.business.publication?.communications?.callbackWithinMinutes;
    return { status: 'followup_recorded', followup_id: row.id, followup_status: row.status.toLowerCase() as Lowercase<typeof row.status>,
      callback_available: !!row.callbackPhone,
      ...(row.callbackPhone && callbackWithin && row.status === 'PENDING' && a.publicationRevision === this.business.publication?.revision
        ? { callback_within_minutes: callbackWithin } : {}),
      notification_status: queued ? 'queued' : row.notifications.length ? 'tracked' : 'queue_only',
      notification_outcomes: row.notifications };
  }
  async withdraw(a: AppointmentAction) {
    if (a.state !== 'PREPARED') return this.view(a);
    this.assertHeld();
    await this.db.appointmentAction.update({ where: { id: a.id }, data: { state: 'WITHDRAWN' } });
    return { status: 'withdrawn' } as const;
  }

  async prepare(input: PrepareInput & { action: Kind }): Promise<Outcome> {
    if (input.slot_id || input.action_token || (input.action === 'CREATE_LEAD' && (input.appointment_id || input.lead_id))) throw invalid();
    const requestFingerprint = digest(input), binding = this.binding(), publication = requirePublication(this.business);
    const previous = await this.db.appointmentAction.findFirst({ where: { ...binding, requestId: input.request_id } });
    if (previous) {
      if (previous.kind === input.action && previous.fingerprint === requestFingerprint && previous.publicationRevision === publication.revision) {
        const result = await this.view(previous);
        if (result.status === 'confirmation_required') {
          const failure = checkPreparedTranscript(this.context, previous);
          if (failure) {
            this.reportConfirmationFailure?.(failure);
            return failure === 'transcript_unavailable'
              ? { status: 'staff_review_required', reason: 'confirmation_evidence_unavailable' }
              : this.withdraw(previous);
          }
        }
        return result;
      }
      if (previous.state === 'PREPARED') await this.db.appointmentAction.update({ where: { id: previous.id }, data: { state: 'WITHDRAWN' } });
      return { status: 'stale_action' };
    }
    if (!this.enabled(input.action)) return { status: 'policy_restriction', reason: 'capability_unavailable' };
    const turns = this.context.turns;
    if (!turns || this.context.turnDelivery === null) {
      this.reportConfirmationFailure?.('transcript_unavailable');
      return { status: 'staff_review_required', reason: 'confirmation_evidence_unavailable' };
    }
    if (!input.problem_description || (input.action === 'REQUEST_STAFF_FOLLOWUP' && !input.reason)) {
      return { status: 'missing_information', reason: 'request_details_required' };
    }
    const grant = await verifiedContact(this.db, binding.businessId, binding.callLogId, this.now(), input.authorization);
    const inbound = this.context.inboundPhone ? this.context.callerNumber : undefined;
    const callbackPhone = input.customer_phone ?? grant?.customer?.phoneNumber ?? inbound;
    if (input.authorization && !grant || callbackPhone && callbackPhone !== inbound && callbackPhone !== grant?.customer?.phoneNumber
      || input.action === 'CREATE_LEAD' && !callbackPhone) return { status: 'verification_required' };
    const estimate = input.estimate_id ? await this.db.estimate.findFirst({
      where: { ...binding, id: input.estimate_id }, select: { context: { select: { services: { select: { serviceId: true } } } } },
    }) : null;
    if (input.estimate_id && !estimate) return { status: 'policy_restriction', reason: 'invalid_reference' };
    if (input.lead_id && !await this.db.lead.findFirst({ where: { ...binding, id: input.lead_id }, select: { id: true } })) {
      return { status: 'policy_restriction', reason: 'invalid_reference' };
    }
    if (input.appointment_id && !await this.db.appointment.findFirst({
      where: { businessId: binding.businessId, id: input.appointment_id,
        OR: [{ retellCallId: this.context.callId }, ...(grant?.customerId ? [{ customerId: grant.customerId }] : [])] }, select: { id: true },
    })) return { status: 'policy_restriction', reason: 'invalid_reference' };
    const ids = [...new Set(input.service_ids ?? estimate?.context.services.map(s => s.serviceId) ?? [])].sort();
    const services = ids.length ? await requireOfferedServices(this.store, this.business, ids) : [];
    const payload = payloadSchema.parse({
      callbackPhone, customerName: input.customer_name, description: input.problem_description, serviceLocation: input.service_location,
      reason: input.reason, serviceIds: ids, serviceNames: services.map(s => s.name), leadId: input.lead_id, estimateId: input.estimate_id,
      appointmentId: input.appointment_id, urgency: (input.urgency ?? 'unknown').toUpperCase(),
    });
    const who = this.business.publication?.communications?.staffTerm ?? 'staff';
    const details = [payload.description, ...payload.serviceNames, payload.serviceLocation, payload.customerName,
      payload.reason?.replaceAll('_', ' '), callbackPhone ? 'callback number ' + callbackPhone : 'without a callback number'].filter(Boolean);
    const question = `May I record the following request for ${who}: ${details.join(', ')}?`;
    this.assertHeld();
    const row = await this.db.$transaction(async tx => {
      await tx.appointmentAction.updateMany({ where: { ...binding, state: 'PREPARED' }, data: { state: 'WITHDRAWN' } });
      return tx.appointmentAction.create({ data: {
        ...binding, versionId: publication.versionId, publicationRevision: publication.revision,
        requestId: input.request_id, kind: input.action, fingerprint: requestFingerprint, payload,
        question, turnCount: turns.length, transcriptDigest: preparedTranscriptDigest(turns), grantId: grant?.id,
        expiresAt: new Date(Math.min(+this.now() + 300_000, grant?.authorizedUntil?.getTime() ?? Infinity)),
        createdAt: this.now(),
      } });
    });
    return this.view(row);
  }

  async execute(id: string, kind: Kind): Promise<Outcome> {
    const row = await this.find(id);
    if (!row || row.kind !== kind) return { status: 'stale_action' };
    if (row.state !== 'PREPARED') return this.view(row);
    if (row.expiresAt <= this.now() || row.publicationRevision !== this.business.publication?.revision) return this.view(row);
    if (!this.enabled(kind)) return { status: 'policy_restriction', reason: 'capability_unavailable' };
    const turns = this.context.turns;
    const confirmation = evaluatePreparedConfirmation(this.context, row);
    if (confirmation.status !== 'confirmed') {
      this.reportConfirmationFailure?.(confirmation.reason);
      if (confirmation.status === 'withdrawn') return this.withdraw(row);
      if (confirmation.status === 'staff_review_required') return { status: 'staff_review_required', reason: 'confirmation_evidence_unavailable' };
      return this.view(row);
    }
    if (row.grantId && !await this.db.appointmentVerification.findFirst({
      where: { id: row.grantId, ...this.binding(), authorizedUntil: { gt: this.now() }, authorization: { not: null } },
    })) return { status: 'verification_required' };
    const payload = payloadSchema.parse(row.payload);
    const { serviceNames, ...identity } = payload;
    const fingerprint = digest(identity), binding = this.binding(), now = this.now();
    this.assertHeld();
    const saved = await this.db.$transaction(async tx => {
      let result: Prisma.InputJsonObject;
      if (kind === 'CREATE_LEAD') {
        const lead = await recordConfirmedLead(tx, {
          ...binding, ...payload, serviceNames, fingerprint, retellCallId: this.context.callId, now,
        });
        result = { lead_id: lead.id };
      } else {
        const staff = this.business.publication?.communications;
        const destinations = this.smsEnabled ? staff?.staffDestinations ?? [] : [];
        const where = { businessId_callLogId_fingerprint: { ...binding, fingerprint } };
        const prior = await tx.staffFollowUp.findUnique({ where });
        const followup = prior ?? await tx.staffFollowUp.create({ data: {
          ...binding, fingerprint, reason: payload.reason!, description: payload.description,
          callbackPhone: payload.callbackPhone, customerName: payload.customerName, serviceLocation: payload.serviceLocation,
          leadId: payload.leadId, estimateId: payload.estimateId, appointmentId: payload.appointmentId, createdAt: now,
          history: { create: { status: 'PENDING', actor: 'caller', createdAt: now } },
        } });
        if (!prior && payload.serviceIds.length) await tx.followUpService.createMany({ data: payload.serviceIds.map(serviceId => ({
          businessId: binding.businessId, followUpId: followup.id, serviceId,
        })) });
        if (!prior && destinations.length) await tx.smsNotification.createMany({ data: destinations.map(recipient => ({
          businessId: binding.businessId, followUpId: followup.id, eventKey: 'staff-followup', recipient,
          body: `${this.business.name}: Staff follow-up requested (${followup.reason.replaceAll('_', ' ')}). Request ID ${followup.id}.`,
          availableAt: now,
        })) });
        result = { followup_id: followup.id };
      }
      return tx.appointmentAction.update({ where: { id }, data: {
        state: 'COMPLETED', outcome: result, evidence: digest([row.fingerprint, turns]),
      } });
    });
    return this.view(saved);
  }
}
