import { DateTime } from 'luxon';
import type { z } from 'zod';
import type { AppointmentAction, Prisma, PrismaClient } from '../../generated/prisma/client.js';
import type { Business, CallContext, PublishedAppointmentType, Store } from '../../types/domain.js';
import { AppError, calendarUnavailable, invalid } from '../../utils/errors.js';
import type { Calendar, CalendarEvent } from '../../integrations/google-calendar/calendar.types.js';
import { requireOfferedServices } from '../services/service.service.js';
import { requirePublication } from '../configuration/configuration.policy.js';
import { pricingAreaFingerprint } from '../pricing/pricing.service.js';
import { normalizeLocation } from '../service-area/coverage.js';
import { verifiedAreaExpiry } from '../service-area/service-area.service.js';
import { findSlots, occupied, reserved, overlaps, validateSlot } from './availability.service.js';
import { bookingLocationMatches, AppointmentService } from './appointment.service.js';
import { digest } from './verification.js';
import { checkPreparedTranscript, evaluatePreparedConfirmation, preparedTranscriptDigest, type ReportConfirmationFailure } from './prepared-confirmation.js';
import { customerSmsAllowed, queueAppointmentSms, queuedSms, reminderPurpose, updatePurpose, type ConsentQuestion } from '../notifications/appointment-notifications.js';
import { frozenPayload, outcome, slotScope, type ActionKind, type Outcome, type PrepareInput, type SearchInput } from './workflow.schema.js';

const json = (v: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(v));
type Scope = z.output<typeof slotScope>;
type Target = Prisma.AppointmentGetPayload<{ include: { items: true, attempt: true, service: true } }>;
const activeStates = ['EXECUTING', 'UNCERTAIN', 'REVIEW'] as const;
class Denied extends Error {
  constructor(readonly result: Outcome) { super(result.status); }
}
function deny(status: 'missing_information' | 'policy_restriction' | 'verification_required' | 'stale_slot' | 'stale_action' | 'staff_review_required' | 'operation_pending', reason?: string): never {
  throw new Denied({ status, reason });
}
export async function appointmentResult(fn: () => Promise<Outcome>): Promise<Outcome> {
  try { return outcome.parse(await fn()); }
  catch (error) {
    if (error instanceof Denied) return error.result;
    if (error instanceof AppError && error.code === 'CALENDAR_UNAVAILABLE') return { status: 'provider_unavailable' };
    if (error instanceof AppError && error.code === 'SLOT_UNAVAILABLE') return { status: 'booking_conflict' };
    throw error;
  }
}
function originalServices(appointment: Pick<Target, 'items' | 'service'>) {
  return appointment.items.length ? appointment.items.map(item => ({ id: item.serviceId, name: item.name }))
    : [{ id: appointment.service.id, name: appointment.service.name }];
}
const grantScope = (kind: ActionKind) => ({ CREATE_APPOINTMENT: 'create', RESCHEDULE_APPOINTMENT: 'reschedule', CANCEL_APPOINTMENT: 'cancel' })[kind];
const sameIds = (a: string[], b: string[]) => digest([...a].sort()) === digest([...b].sort());

// One session is used only inside the tenant lock, with the selected calendar locked for mutations.
export class AppointmentWorkflow {
  constructor(private db: PrismaClient, private store: Store, private calendar: Calendar, private bookings: AppointmentService,
    private business: Business, private context: CallContext, private callLogId: string, private now: () => Date,
    private assertHeld: () => void, private areaSecret?: string, private smsSender?: string,
    private reportConfirmationFailure?: ReportConfirmationFailure) { }
  private binding() {
    const p = requirePublication(this.business);
    return { businessId: this.business.id, callLogId: this.callLogId, versionId: p.versionId, publicationRevision: p.revision };
  }
  private async grant(token?: string, id?: string, scope = 'lookup') {
    if (!token && !id) deny('verification_required');
    const row = await this.db.appointmentVerification.findFirst({
      where: {
        businessId: this.business.id,
        callLogId: this.callLogId,
        ...(id ? { id, authorization: { not: null } } : { authorization: token }),
        scopes: { has: scope },
        authorizedUntil: { gt: this.now() },
        customerId: { not: null }
      }
    });
    if (!row?.customerId) deny('verification_required');
    return { ...row, customerId: row.customerId };
  }
  async lookup(token: string, after?: string): Promise<Outcome> {
    const grant = await this.grant(token);
    const where = { businessId: this.business.id, customerId: grant.customerId, status: 'CONFIRMED' as const, startTime: { gte: this.now() } };
    const cursor = after ? await this.db.appointment.findFirst({ where: { ...where, id: after } }) : null;
    if (after && !cursor) deny('verification_required');
    const rows = await this.db.appointment.findMany({
      where: { ...where, ...(cursor ? { OR: [{ startTime: { gt: cursor.startTime } }, { startTime: cursor.startTime, id: { gt: cursor.id } }] } : {}) },
      orderBy: [{ startTime: 'asc' }, { id: 'asc' }],
      take: 11,
      include: { items: true, service: true, actions: { where: { state: { in: [...activeStates] } }, select: { id: true }, take: 1 } }
    });
    return {
      status: 'appointments',
      authorization: token,
      expires_at: grant.authorizedUntil!.toISOString(),
      appointments: rows.slice(0, 10).map(appointment => {
        const services = originalServices(appointment);
        return {
          appointment_id: appointment.id,
          start: this.local(appointment.startTime),
          end: this.local(appointment.endTime),
          appointment_type: appointment.typeName,
          services: services.map(service => service.name),
          service_ids: services.map(service => service.id),
          status: appointment.actions.length ? 'pending' as const : 'confirmed' as const,
        };
      }),
      next_cursor: rows.length > 10 ? rows[9]!.id : null
    };
  }
  private local(time: Date) { return DateTime.fromJSDate(time, { zone: this.business.timezone }).toISO()!; }
  private async target(id: string | undefined, customerId: string) {
    if (!id) deny('missing_information', 'appointment_id');
    const row = await this.db.appointment.findFirst({ where: { id, businessId: this.business.id, customerId }, include: { items: true, service: true, attempt: true } });
    if (!row) deny('verification_required');
    return row;
  }
  private changePolicy(a: Target, kind: ActionKind) {
    const t = this.business.publication?.appointmentTypes.find(t => t.appointment_type_id === a.typeId);
    if (!t || a.attempt.calendarId !== this.business.calendarId || a.attempt.googleSubject !== (this.business.googleSubject ?? null)) deny('staff_review_required');
    const cancel = kind === 'CANCEL_APPOINTMENT';
    if (!(cancel ? t.cancel_allowed : t.reschedule_allowed) || t.staff_review_required) deny('staff_review_required');
    if (a.status !== 'CONFIRMED' || +a.startTime <= +this.now() || +a.startTime - +this.now() < (cancel ? t.cancel_notice_minutes ?? 0 : t.reschedule_notice_minutes ?? 0) * 60000) deny('policy_restriction');
    return t;
  }
  private async policy(ids: string[], typeId?: string) {
    const services = await requireOfferedServices(this.store, this.business, ids);
    const p = requirePublication(this.business);
    const types = p.appointmentTypes.filter(t => t.ai_bookable && t.staff_review_required === false && (t.purpose !== 'direct' || p.directBooking)
      && (!t.calendar_ref || t.calendar_ref === this.business.calendarId) && services.every(s => s.profile?.appointmentTypeIds?.includes(t.appointment_type_id)));
    if (!typeId && types.length > 1) throw new Denied({ status: 'choose_type', appointment_types: types.map(t => ({ id: t.appointment_type_id, name: t.name })) });
    const t = typeId ? types.find(t => t.appointment_type_id === typeId) : types[0];
    if (!t) deny('policy_restriction');
    const scheduling = {
      ...this.business,
      minimumNoticeMinutes: Math.max(this.business.minimumNoticeMinutes, t.lead_time_minutes ?? 0),
      bufferBeforeMinutes: t.buffer_before_minutes ?? 0,
      bufferAfterMinutes: t.buffer_after_minutes ?? 0
    };
    const selected = {
      ...services[0]!,
      name: t.name,
      durationMinutes: t.duration_minutes,
      bookingPolicy: {
        minimumNoticeMinutes: scheduling.minimumNoticeMinutes,
        bufferBeforeMinutes: scheduling.bufferBeforeMinutes,
        bufferAfterMinutes: scheduling.bufferAfterMinutes
      }
    };
    return { t, services, scheduling, selected };
  }
  private areaExpiry(scope: Scope) {
    if (!this.business.publication?.serviceAreaCheck) return Infinity;
    const evidence = scope.area;
    if (!this.areaSecret || !evidence?.area_token) deny('missing_information', 'verified_service_area');
    const expires = verifiedAreaExpiry(evidence.area_token, this.areaSecret, {
      ...this.binding(),
      callId: this.context.callId,
      revision: this.binding().publicationRevision,
      serviceIds: scope.serviceIds,
      location: evidence.location
    }, this.now());
    if (!expires) deny('stale_slot', 'service_area');
    return expires;
  }
  private async assertOriginalScope(appointment: Target, scope: Scope) {
    if (!sameIds(scope.serviceIds, originalServices(appointment).map(service => service.id)) || scope.typeId !== appointment.typeId)
      deny('policy_restriction', 'original_service_scope');
    if (scope.address !== (appointment.serviceAddress ?? undefined)) deny('policy_restriction', 'time_changes_only');
    if (!this.business.publication?.serviceAreaCheck || !scope.area?.area_token) return;
    const original = await this.db.appointmentAction.findFirst({
      where: { id: appointment.bookingRequestId, businessId: this.business.id, kind: 'CREATE_APPOINTMENT' },
      select: { slotId: true },
    });
    const slot = original?.slotId ? await this.db.appointmentSlot.findFirst({
      where: { id: original.slotId, businessId: this.business.id }, select: { scope: true },
    }) : null;
    const stored = slotScope.safeParse(slot?.scope);
    const location = stored.data?.area?.location;
    if (!location) deny('staff_review_required', 'original_service_location_unavailable');
    const originalLocation = normalizeLocation(location);
    const confirmedLocation = normalizeLocation(scope.area.location);
    if (Object.keys(originalLocation).some(key => {
      const field = key as keyof typeof originalLocation;
      return originalLocation[field] && originalLocation[field] !== confirmedLocation[field];
    })) deny('policy_restriction', 'original_service_location');
  }
  async search(input: SearchInput): Promise<Outcome> {
    if (!this.business.calendarId) throw calendarUnavailable();
    const grant = input.authorization ? await this.grant(input.authorization, undefined, input.appointment_id ? 'reschedule' : 'create') : null;
    if (this.business.publication?.verificationRequired && !grant) deny('verification_required');
    const a = input.appointment_id ? await this.target(input.appointment_id, (grant ?? deny('verification_required')).customerId) : undefined;
    if (a) this.changePolicy(a, 'RESCHEDULE_APPOINTMENT');
    const { t, scheduling, selected } = await this.policy(input.service_ids, input.appointment_type_id ?? a?.typeId ?? undefined);
    const address = input.service_address ?? a?.serviceAddress ?? undefined;
    if (t.location === 'on_site' && !address) deny('missing_information', 'service_address');
    const scope = slotScope.parse({ typeId: t.appointment_type_id, serviceIds: [...input.service_ids].sort(), address, area: input.service_area });
    if (a) await this.assertOriginalScope(a, scope);
    const expiresAt = new Date(Math.min(+this.now() + 300000, this.areaExpiry(scope)));
    if (a) {
      const event = await this.calendar.get(this.business, a.googleCalendarEventId);
      if (!event || !this.matches(event, a) || +event.start !== +a.startTime || +event.end !== +a.endTime || event.etag !== a.providerETag)
        deny('staff_review_required', 'calendar_event_changed');
    }
    const slots = await findSlots(this.store, this.calendar, scheduling, selected, input, this.now(), a);
    this.assertHeld();
    const saved = await this.db.$transaction(slots.map(slot => this.db.appointmentSlot.create({
      data: {
        ...this.binding(),
        scope: json(scope),
        startTime: slot.start,
        endTime: slot.end,
        expiresAt,
        calendarId: this.business.calendarId!,
        googleSubject: this.business.googleSubject,
        appointmentId: a?.id,
        appointmentRevision: a?.revision,
        services: { createMany: { data: scope.serviceIds.map(serviceId => ({ serviceId })) } }
      }
    })));
    return {
      status: saved.length ? 'available' : 'no_availability',
      timezone: this.business.timezone,
      available_slots: saved.map(s => ({ slot_id: s.id, start: this.local(s.startTime), end: this.local(s.endTime) }))
    };
  }
  private async slot(id: string | undefined, a?: Target) {
    if (!id) deny('missing_information', 'slot_id');
    const row = await this.db.appointmentSlot.findFirst({
      where: {
        ...this.binding(),
        id,
        expiresAt: { gt: this.now() },
        calendarId: this.business.calendarId ?? '',
        googleSubject: this.business.googleSubject ?? null,
        appointmentId: a?.id ?? null,
        appointmentRevision: a?.revision ?? null
      }
    });
    if (!row) deny('stale_slot');
    const scope = slotScope.parse(row.scope);
    if (a) await this.assertOriginalScope(a, scope);
    this.areaExpiry(scope);
    const policy = await this.policy(scope.serviceIds, scope.typeId);
    const interval = validateSlot(policy.scheduling, policy.selected, row.startTime, this.now());
    if (+interval.end !== +row.endTime) deny('stale_slot');
    return { row, scope, ...policy, interval };
  }
  private async estimate(id: string | undefined, scope: Scope, t: PublishedAppointmentType) {
    if (!t.estimate_required) return;
    if (!id) deny('missing_information', 'estimate_id');
    const row = await this.db.estimate.findFirst({ where: { id, ...this.binding() }, include: { context: { include: { services: true } } } });
    const area = scope.area && this.business.publication?.serviceAreaCheck && this.areaSecret ? pricingAreaFingerprint(this.areaSecret, this.business.id, this.context.callId, scope.area.location) : null;
    if (!row || row.context.areaFingerprint !== area || !sameIds(scope.serviceIds, row.context.services.map(s => s.serviceId))) deny('policy_restriction', 'estimate_scope');
  }
  private owner(id: string) { return { id, businessId: this.business.id, callLogId: this.callLogId }; }
  private view(a: AppointmentAction): Outcome {
    if (a.outcome) return outcome.parse(a.outcome);
    if (a.state === 'PREPARED' && a.publicationRevision !== this.business.publication?.revision) return { status: 'stale_action' };
    if (a.state === 'PREPARED') {
      if (a.expiresAt <= this.now()) return { status: 'action_expired' };
      const questions = frozenPayload.parse(a.payload).smsQuestions;
      return { status: 'confirmation_required', action_token: a.id, question: a.question, expires_at: a.expiresAt.toISOString(),
        ...(questions.length ? { sms_questions: questions } : {}) };
    }
    if (a.state === 'WITHDRAWN') return { status: 'withdrawn' };
    if (a.state === 'REVIEW') return { status: 'staff_review_required' };
    return { status: a.state === 'UNCERTAIN' ? 'uncertain_outcome' : 'operation_pending' };
  }
  private async withdraw(id: string): Promise<Outcome> {
    const owner = this.owner(id);
    this.assertHeld();
    const changed = await this.db.appointmentAction.updateMany({ where: { ...owner, state: 'PREPARED' }, data: { state: 'WITHDRAWN' } });
    if (changed.count) return { status: 'withdrawn' };
    const current = await this.db.appointmentAction.findFirst({ where: owner });
    if (!current) deny('stale_action');
    return this.view(current);
  }
  async prepare(input: PrepareInput): Promise<Outcome> {
    if (input.action === 'WITHDRAW') {
      if (!input.action_token) deny('missing_information', 'action_token');
      return this.withdraw(input.action_token);
    }
    if (input.action === 'CREATE_LEAD' || input.action === 'REQUEST_STAFF_FOLLOWUP'
      || input.lead_id || input.service_ids || input.service_location || input.reason || input.urgency) throw invalid();
    const binding = this.binding(), fingerprint = digest(input);
    const prior = await this.db.appointmentAction.findFirst({ where: { businessId: this.business.id, callLogId: this.callLogId, requestId: input.request_id } });
    if (prior) {
      if (prior.fingerprint !== fingerprint || prior.publicationRevision !== binding.publicationRevision) {
        await this.db.appointmentAction.updateMany({ where: { id: prior.id, state: 'PREPARED' }, data: { state: 'WITHDRAWN' } });
        deny('stale_action');
      }
      const result = this.view(prior);
      if (result.status === 'confirmation_required') {
        const failure = checkPreparedTranscript(this.context, prior);
        if (failure) {
          this.reportConfirmationFailure?.(failure);
          if (failure === 'transcript_unavailable') deny('staff_review_required', 'confirmation_evidence_unavailable');
          return this.withdraw(prior.id);
        }
      }
      return result;
    }
    // A newly proposed action supersedes any earlier, unexecuted proposal, including after a correction.
    await this.db.appointmentAction.updateMany({ where: { businessId: this.business.id, callLogId: this.callLogId, state: 'PREPARED' }, data: { state: 'WITHDRAWN' } });
    if (!this.business.calendarId) throw calendarUnavailable();
    const change = input.action !== 'CREATE_APPOINTMENT';
    const grant = change || this.business.publication?.verificationRequired || input.authorization ? await this.grant(input.authorization, undefined, grantScope(input.action)) : null;
    const a = change ? await this.target(input.appointment_id, grant!.customerId) : undefined;
    const changeType = a ? this.changePolicy(a, input.action) : undefined;
    if (change && (input.customer_name || input.customer_phone || input.problem_description || input.estimate_id)) throw invalid();
    if (!change && input.appointment_id || input.action === 'CANCEL_APPOINTMENT' && input.slot_id || input.action_token) throw invalid();
    const s = input.action !== 'CANCEL_APPOINTMENT' ? await this.slot(input.slot_id, a) : undefined;
    const t = s?.t ?? changeType!;
    if (!change && (!input.customer_name || !input.customer_phone)) deny('missing_information', 'customer_name_and_phone');
    if (!change && grant) {
      const customer = await this.db.customer.findFirst({ where: { id: grant.customerId, businessId: this.business.id, phoneNumber: input.customer_phone } });
      if (!customer) deny('verification_required');
    }
    if (s && !change) await this.estimate(input.estimate_id, s.scope, t);
    const services = s ? s.services.map(x => ({ id: x.id, name: x.name })) : originalServices(a!);
    const location = t.location === 'at_business' ? this.business.address
      : t.location === 'on_site' ? s?.scope.address ?? a?.serviceAddress ?? '' : '';
    const recipient = change && a ? (await this.db.customer.findUnique({
      where: { id_businessId: { id: a.customerId, businessId: this.business.id } }, select: { phoneNumber: true },
    }))?.phoneNumber : input.customer_phone;
    const settings = this.business.publication?.communications;
    const smsQuestions: ConsentQuestion[] = [];
    if (this.smsSender && recipient && (grant || (this.context.inboundPhone && recipient === this.context.callerNumber))) {
      const suppression = await this.db.smsSenderSuppression.findUnique({ where: { sender_recipient: { sender: this.smsSender, recipient } } });
      if (!suppression?.blocked && settings?.smsUpdates
        && !await customerSmsAllowed(this.db, this.business.id, recipient, updatePurpose, suppression?.consentAfter)) {
        smsQuestions.push({ purpose: 'appointment_updates',
          question: `May ${this.business.name} text appointment updates to the number ending in ${recipient.slice(-4)}?` });
      }
      if (!suppression?.blocked && settings?.reminders && s && +s.row.startTime > +this.now() + settings.reminderLeadMinutes * 60_000
        && (!a || !await customerSmsAllowed(this.db, this.business.id, recipient, reminderPurpose(a.id), suppression?.consentAfter))) {
        smsQuestions.push({ purpose: 'reminders',
          question: `May ${this.business.name} send one text reminder for this appointment to the number ending in ${recipient.slice(-4)}?` });
      }
    }
    const payload = frozenPayload.parse({
      calendarLocation: change ? undefined : location,
      typeId: t.appointment_type_id,
      typeName: t.name,
      services,
      customer_name: input.customer_name,
      customer_phone: input.customer_phone,
      problem_description: input.problem_description,
      smsQuestions,
      estimate_id: input.estimate_id,
      calendarId: this.business.calendarId,
      googleSubject: this.business.googleSubject ?? null
    });
    const when = (d: Date) => DateTime.fromJSDate(d, { zone: this.business.timezone }).toFormat('cccc, LLLL d, yyyy, h:mm a ZZZZ');
    const action = change ? (s ? 'reschedule' : 'cancel') : 'book';
    const times = a ? when(a.startTime) + (s ? ' to ' + when(s.row.startTime) : '') : when(s!.row.startTime);
    const geography = s?.scope.area?.location;
    const area = geography ? [geography.city,geography.region,geography.postal_code,geography.country].filter(Boolean).join(' ') : '';
    const detail = [t.name, 'for ' + services.map(x => x.name).join(' and '), times, location ? 'at ' + location : t.location.replace('_', ' '),
    input.customer_name ? 'for ' + input.customer_name : '', input.customer_phone ? 'contact number ' + input.customer_phone : '',
    area, s ? t.duration_minutes + ' minutes' : '', input.problem_description ?? '',
    t.fee_policy ?? ''].filter(Boolean).join(', ');
    const question = 'Would you like me to ' + action + ' ' + detail + '?';
    const turns = this.context.turns;
    if (!turns || this.context.turnDelivery === null) {
      this.reportConfirmationFailure?.('transcript_unavailable');
      deny('staff_review_required', 'confirmation_evidence_unavailable');
    }
    const expiresAt = new Date(Math.min(+this.now() + 300000, s ? +s.row.expiresAt : Infinity, grant?.authorizedUntil?.getTime() ?? Infinity));
    this.assertHeld();
    const row = await this.db.appointmentAction.create({
      data: {
        ...binding,
        kind: input.action,
        requestId: input.request_id,
        fingerprint,
        payload: json(payload),
        slotId: s?.row.id,
        grantId: grant?.id,
        appointmentId: a?.id,
        appointmentRevision: a?.revision,
        question,
        turnCount: turns.length,
        transcriptDigest: preparedTranscriptDigest(turns),
        createdAt: this.now(),
        expiresAt
      }
    });
    return this.view(row);
  }
  private async finish(a: AppointmentAction, result: Outcome, state: 'FAILED' | 'REVIEW' | 'UNCERTAIN') {
    this.assertHeld();
    await this.db.appointmentAction.updateMany({
      where: { id: a.id, businessId: this.business.id, state: { in: ['PREPARED', ...activeStates] } },
      data: { state, outcome: state === 'UNCERTAIN' ? undefined : json(result) }
    });
    return result;
  }
  private matches(event: CalendarEvent, a: Target) {
    return event.id === a.googleCalendarEventId && event.status === 'confirmed' && event.businessId === a.businessId
      && event.bookingRequestId === a.bookingRequestId && event.fingerprint === a.attempt.fingerprint;
  }
  private async commitChange(action: AppointmentAction, a: Target, event: CalendarEvent | null, providerOutcome: string): Promise<Outcome> {
    const move = action.kind === 'RESCHEDULE_APPOINTMENT';
    const revision = a.revision + 1;
    const result: Outcome = { status: move ? 'rescheduled' : 'cancelled', appointment_id: a.id, revision };
    const snapshot = (v: { status: string, startTime: Date, endTime: Date }) => ({ status: v.status, start: v.startTime.toISOString(), end: v.endTime.toISOString() });
    const updated = {
      status: move ? 'CONFIRMED' as const : 'CANCELLED' as const,
      startTime: event?.start ?? a.startTime,
      endTime: event?.end ?? a.endTime
    };
    this.assertHeld();
    await this.db.$transaction(async tx => {
      const claimed = await tx.appointmentAction.updateMany({
        where: { id: action.id, businessId: this.business.id, state: { in: [...activeStates] } },
        data: { state: 'COMPLETED', outcome: json(result) }
      });
      if (claimed.count !== 1) deny('stale_action');
      const changed = await tx.appointment.updateMany({
        where: { businessId: this.business.id, id: a.id, revision: action.appointmentRevision!, status: 'CONFIRMED' },
        data: {
          ...updated,
          revision,
          reservedStart: action.reservedStart,
          reservedEnd: action.reservedEnd,
          providerETag: event?.etag ?? null
        }
      });
      if (changed.count !== 1) deny('stale_action');
      await tx.smsNotification.updateMany({
        where: { businessId: this.business.id, appointmentId: a.id, appointmentRevision: a.revision, state: { in: [...queuedSms] }, dispatchStartedAt: null },
        data: { state: 'INVALIDATED' }
      });
      const payload = frozenPayload.parse(action.payload);
      await queueAppointmentSms(tx, { ...a, ...updated, revision }, move ? 'appointment-rescheduled' : 'appointment-cancelled',
        this.context.callId, action.id, this.now(), payload.smsGranted, action.createdAt);
      await tx.appointmentChange.create({
        data: {
          businessId: this.business.id,
          appointmentId: a.id,
          actionId: action.id,
          revision,
          before: snapshot(a),
          after: snapshot(updated),
          providerOutcome,
          notificationIntent: move ? 'appointment_rescheduled' : 'appointment_cancelled'
        }
      });
    });
    return result;
  }
  async execute(id: string, kind: ActionKind): Promise<Outcome> {
    const a = await this.db.appointmentAction.findFirst({ where: { ...this.owner(id), kind } });
    if (!a) deny('stale_action');
    if (a.state !== 'PREPARED') return this.status(id);
    if (a.expiresAt <= this.now()) return { status: 'action_expired' };
    const p = frozenPayload.parse(a.payload);
    if (a.publicationRevision !== this.binding().publicationRevision || a.versionId !== this.binding().versionId) deny('stale_action');
    if (p.calendarId !== this.business.calendarId || p.googleSubject !== (this.business.googleSubject ?? null)) deny('staff_review_required');
    const turns = this.context.turns;
    const confirmation = evaluatePreparedConfirmation(this.context, a, p.smsQuestions);
    if (confirmation.status !== 'confirmed') {
      this.reportConfirmationFailure?.(confirmation.reason);
      if (confirmation.status === 'withdrawn') return this.withdraw(id);
      if (confirmation.status === 'staff_review_required') deny('staff_review_required', 'confirmation_evidence_unavailable');
      return this.view(a);
    }
    const { smsGranted } = confirmation;
    const grant = a.grantId ? await this.grant(undefined, a.grantId, grantScope(kind)) : null;
    const target = a.appointmentId ? await this.target(a.appointmentId, (grant ?? deny('verification_required')).customerId) : undefined;
    if (target) {
      this.changePolicy(target, kind);
      if (target.revision !== a.appointmentRevision) deny('stale_action');
      if (await this.db.appointmentAction.findFirst({ where: { businessId: this.business.id, appointmentId: target.id, state: { in: [...activeStates] } } })) deny('operation_pending');
    }
    const s = kind !== 'CANCEL_APPOINTMENT' ? await this.slot(a.slotId ?? undefined, target) : undefined;
    if (s && !target) await this.estimate(p.estimate_id, s.scope, s.t);
    const padded = s ? reserved(s.scheduling, s.interval) : undefined;
    // Creation checks conflicts under this same calendar lock in AppointmentService immediately before insertion.
    if (target && s && padded && (await occupied(this.store, this.calendar, s.scheduling, padded, target.bookingRequestId, target)).some(v => overlaps(v, padded))) {
      return this.finish(a, { status: 'booking_conflict' }, 'FAILED');
    }
    let original: CalendarEvent | null = null;
    if (target) {
      original = await this.calendar.get(this.business, target.googleCalendarEventId);
      if (original && (!this.matches(original, target) || !original.etag || (target.providerETag && target.providerETag !== original.etag)
        || +original.start !== +target.startTime || +original.end !== +target.endTime)) return this.finish(a, { status: 'staff_review_required' }, 'FAILED');
      if (!original && (kind !== 'CANCEL_APPOINTMENT' || !target.providerETag || !await this.calendar.absenceVerified?.(this.business, target.googleCalendarEventId))) {
        return this.finish(a, { status: 'staff_review_required' }, 'FAILED');
      }
    }
    this.assertHeld();
    const claimed = await this.db.appointmentAction.updateMany({
      where: { id, state: 'PREPARED', expiresAt: { gt: this.now() } },
      data: {
        state: 'EXECUTING',
        evidence: digest([a.fingerprint, turns]),
        payload: json({ ...p, smsGranted }),
        providerETag: original?.etag,
        reservedStart: padded?.start,
        reservedEnd: padded?.end
      }
    });
    if (!claimed.count) return { status: 'stale_action' };
    const executing = { ...a, payload: { ...p, smsGranted }, reservedStart: padded?.start ?? null, reservedEnd: padded?.end ?? null };
    try {
      this.assertHeld();
      if (!target && s) {
        await this.bookings.createLocked({
          business_id: this.business.id,
          booking_request_id: id,
          service_id: s.selected.id,
          customer_name: p.customer_name!,
          customer_phone: p.customer_phone!,
          service_address: s.scope.address ?? '',
          calendar_location: p.calendarLocation,
          problem_description: p.problem_description ?? p.typeName,
          appointment_start: s.row.startTime.toISOString(),
        },
          this.business, this.context, this.assertHeld, s.selected);
        const saved = await this.db.appointmentAction.findUniqueOrThrow({ where: { id } });
        return this.view(saved);
      }
      if (!target) deny('stale_action');
      if (s) {
        if (!original || !this.calendar.move) deny('staff_review_required');
        const event = await this.calendar.move(this.business, original, s.interval, id);
        if (!this.matches(event, target) || event.operationId !== id || +event.start !== +s.interval.start || +event.end !== +s.interval.end) throw calendarUnavailable();
        return await this.commitChange(executing, target, event, 'updated');
      }
      if (original) {
        if (!this.calendar.cancel) deny('staff_review_required');
        await this.calendar.cancel(this.business, original);
      }
      return await this.commitChange(executing, target, null, original ? 'deleted' : 'already_absent');
    } catch (error) {
      if (kind === 'CREATE_APPOINTMENT' && error instanceof AppError && ['CALENDAR_UNAVAILABLE', 'SLOT_UNAVAILABLE'].includes(error.code))
        return this.finish(a, { status: error.code === 'SLOT_UNAVAILABLE' ? 'booking_conflict' : 'provider_unavailable' }, 'FAILED');
      return this.finish(a, { status: 'uncertain_outcome' }, 'UNCERTAIN');
    }
  }
  async status(id: string, recheckReviewed = false): Promise<Outcome> {
    const a = await this.db.appointmentAction.findFirst({ where: this.owner(id) });
    if (!a) deny('stale_action');
    if (a.state !== 'UNCERTAIN' && a.state !== 'EXECUTING' && !(recheckReviewed && a.state === 'REVIEW' && a.evidence)) return this.view(a);
    const p = frozenPayload.parse(a.payload);
    if (!this.business.calendarId) return { status: 'provider_unavailable' };
    if (p.calendarId !== this.business.calendarId || p.googleSubject !== (this.business.googleSubject ?? null)) return this.finish(a, { status: 'staff_review_required' }, 'REVIEW');
    // Recovery only observes external state. No provider mutation is repeated here.
    try {
      if (a.kind === 'CREATE_APPOINTMENT') {
        const attempt = await this.store.attempt(id, this.business.id);
        if (!attempt || attempt.state === 'PREPARED' || attempt.state === 'FAILED') {
          if (attempt?.state === 'PREPARED') await this.store.markAttempt(id, this.business.id, 'FAILED', 'BOOKING_INTERRUPTED');
          return this.finish(a, { status: attempt?.failureCode === 'SLOT_UNAVAILABLE' ? 'booking_conflict' : 'staff_review_required' }, 'FAILED');
        }
        const found = await this.calendar.get(this.business, attempt.eventId);
        if (!found || found.id !== attempt.eventId || found.businessId !== this.business.id || found.bookingRequestId !== id
          || found.status !== 'confirmed' || found.fingerprint !== attempt.fingerprint || +found.start !== +attempt.startTime || +found.end !== +attempt.endTime
          || !bookingLocationMatches(found, attempt))
          return this.finish(a, { status: 'staff_review_required' }, 'REVIEW');
        this.assertHeld();
        await this.store.confirm(attempt, found.etag, this.now());
        return this.view(await this.db.appointmentAction.findUniqueOrThrow({ where: { id } }));
      }
      const target = await this.db.appointment.findFirst({ where: { id: a.appointmentId!, businessId: this.business.id }, include: { items: true, attempt: true, service: true } });
      if (!target || target.revision !== a.appointmentRevision) return this.finish(a, { status: 'staff_review_required' }, 'REVIEW');
      const found = await this.calendar.get(this.business, target.googleCalendarEventId);
      if (a.kind === 'CANCEL_APPOINTMENT' && !found && await this.calendar.absenceVerified?.(this.business, target.googleCalendarEventId))
        return this.commitChange(a, target, null, 'verified_absent');
      const slot = a.slotId ? await this.db.appointmentSlot.findUnique({ where: { id: a.slotId } }) : null;
      if (slot && found && this.matches(found, target) && found.operationId === id && +found.start === +slot.startTime && +found.end === +slot.endTime)
        return this.commitChange(a, target, found, 'verified_update');
      return this.finish(a, { status: 'staff_review_required' }, 'REVIEW');
    } catch { return { status: 'uncertain_outcome' }; }
  }
}
