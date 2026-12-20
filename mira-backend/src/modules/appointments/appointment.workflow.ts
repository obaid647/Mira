import { DateTime } from 'luxon';
import type { z } from 'zod';
import type { AppointmentAction, Prisma, PrismaClient } from '../../generated/prisma/client.js';
import type { Business, CallContext, PublishedAppointmentType, Store } from '../../types/domain.js';
import { AppError, calendarUnavailable } from '../../utils/errors.js';
import type { Calendar, CalendarEvent } from '../../integrations/google-calendar/calendar.types.js';
import { requireOfferedServices } from '../services/service.service.js';
import { requirePublication } from '../configuration/configuration.policy.js';
import { pricingAreaFingerprint } from '../pricing/pricing.service.js';
import { checkCoverage, normalizeLocation } from '../service-area/coverage.js';
import { resolveScope } from '../services/service-scope.js';
import { serviceIds } from '../services/service.schema.js';
import { fingerprint } from '../../utils/identity.js';
import { findSlots, occupied, reserved, overlaps, validateSlot } from './availability.service.js';
import { bookingLocationMatches, AppointmentService } from './appointment.service.js';
import { digest } from './verification.js';
import { confirmationEvidence } from './confirmation.js';
import { frozenPayload, outcome, slotScope, type ActionKind, type Outcome, type SearchInput, type WriteInput } from './workflow.schema.js';

const json = (v: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(v));
type Scope = z.output<typeof slotScope>;
type Target = Prisma.AppointmentGetPayload<{ include: { items: true, attempt: true, service: true } }>;
const activeStates = ['EXECUTING', 'UNCERTAIN', 'REVIEW'] as const;
class Denied extends Error {
  constructor(readonly result: Outcome) { super(result.status); }
}
function deny(status: 'missing_information' | 'policy_restriction' | 'verification_required' | 'stale_slot' | 'stale_action' | 'staff_review_required' | 'operation_pending' | 'unsupported_location' | 'coverage_conflict', reason?: string): never {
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
  return appointment.items.length ? appointment.items.map(item => ({ id: item.serviceId, name: item.name })).sort((a, b) => a.id.localeCompare(b.id))
    : [{ id: appointment.service.id, name: appointment.service.name }];
}
const grantScope = (kind: ActionKind) => ({ CREATE_APPOINTMENT: 'create', RESCHEDULE_APPOINTMENT: 'reschedule', CANCEL_APPOINTMENT: 'cancel' })[kind];
export const directRequestId = (kind: string, requestId: string) => 'direct:' + digest([kind, requestId]);
export const requestConflict = () => new AppError('IDEMPOTENCY_CONFLICT', 'Use the original request ID and confirmed details for a retry.', 409);
const sameIds = (a: string[], b: string[]) => digest([...a].sort()) === digest([...b].sort());

// One session is used only inside the tenant lock, with the selected calendar locked for mutations.
export class AppointmentWorkflow {
  constructor(private db: PrismaClient, private store: Store, private calendar: Calendar, private bookings: AppointmentService,
    private business: Business, private context: CallContext, private callLogId: string, private now: () => Date,
    private assertHeld: () => void, private areaSecret?: string) { }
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
          revision: appointment.revision,
          spoken_time: this.spokenTime(appointment.startTime),
          location_label: appointment.serviceAddress ?? undefined,
          fee_policy: this.business.publication?.appointmentTypes.find(type => type.appointment_type_id === appointment.typeId)?.fee_policy ?? undefined,
          start: this.local(appointment.startTime),
          end: this.local(appointment.endTime),
          appointment_type: this.business.publication?.appointmentTypes.find(type => type.appointment_type_id === appointment.typeId)?.name
            ?? appointment.typeName,
          services: services.map(service => service.name),
          service_ids: services.map(service => service.id),
          status: appointment.actions.length ? 'pending' as const : 'confirmed' as const,
        };
      }),
      next_cursor: rows.length > 10 ? rows[9]!.id : null
    };
  }
  private local(time: Date) { return DateTime.fromJSDate(time, { zone: this.business.timezone }).toISO()!; }
  private spokenTime(time: Date) {
    return DateTime.fromJSDate(time, { zone: this.business.timezone }).setLocale('en').toFormat('cccc, LLLL d, yyyy, h:mm a ZZZZ');
  }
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
  private checkLocation(services: Parameters<typeof checkCoverage>[1], location: Scope['location']) {
    if (!this.business.publication?.serviceAreaCheck) return;
    const coverage = checkCoverage(this.business, services, location);
    if (coverage.status === 'missing_location') throw new Denied({ status: coverage.status, missing_fields: coverage.missing_fields });
    if (coverage.status === 'conflict') deny('coverage_conflict');
    if (coverage.status === 'unsupported') deny('unsupported_location');
    if (coverage.status === 'unavailable') deny('staff_review_required', 'coverage_unavailable');
  }

  private async originalLocation(appointment: Target) {
    const original = await this.db.appointmentAction.findFirst({
      where: { id: appointment.bookingRequestId, businessId: this.business.id, kind: 'CREATE_APPOINTMENT' },
      select: { slot: { select: { scope: true } } },
    });
    const stored = slotScope.safeParse(original?.slot?.scope);
    if (!stored.data?.location && this.business.publication?.serviceAreaCheck) {
      deny('staff_review_required', 'original_service_location_unavailable');
    }
    return stored.data?.location;
  }

  async search(input: SearchInput): Promise<Outcome> {
    if (!this.business.calendarId) throw calendarUnavailable();
    const ref = input.appointment_ref;
    const token = ref?.authorization ?? input.authorization;
    const grant = token ? await this.grant(token, undefined, ref ? 'reschedule' : 'create') : null;
    if (this.business.publication?.verificationRequired && !grant) deny('verification_required');
    const a = ref ? await this.target(ref.appointment_id, (grant ?? deny('verification_required')).customerId) : undefined;
    if (a) {
      if (a.revision !== ref!.revision) deny('stale_action');
      this.changePolicy(a, 'RESCHEDULE_APPOINTMENT');
    }
    let ids: string[];
    if (a) ids = originalServices(a).map(service => service.id);
    else {
      const { match, services } = resolveScope(await this.store.services(this.business.id, this.binding().versionId), input);
      const parsed = serviceIds.safeParse(services.map(service => service.id));
      if (match.status !== 'supported' || !parsed.success) return { ...match, status: 'clarify_service' };
      ids = parsed.data;
    }
    ids.sort();
    const { t, services, scheduling, selected } = await this.policy(ids, a?.typeId ?? input.appointment_type_id);
    const address = a ? a.serviceAddress ?? undefined : t.location === 'on_site' ? input.location?.address : undefined;
    if (t.location === 'on_site' && !address) deny('missing_information', 'service_address');
    const location = a ? await this.originalLocation(a) : input.location?.country
      ? normalizeLocation({ ...input.location, country: input.location.country }) : undefined;
    this.checkLocation(services, location);
    const scope = slotScope.parse({ typeId: t.appointment_type_id, serviceIds: ids, address, location });
    const expiresAt = new Date(+this.now() + 300000);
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
      services: services.map(service => ({ service_id: service.id, name: service.name })),
      appointment_type: t.name,
      location_label: this.locationLabel(t, scope.address),
      estimate_required: t.estimate_required === true,
      fee_policy: t.fee_policy ?? undefined,
      available_slots: saved.map(s => ({ slot_id: s.id, start: this.local(s.startTime), end: this.local(s.endTime),
        spoken_time: this.spokenTime(s.startTime) }))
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
    if (a && (!sameIds(scope.serviceIds, originalServices(a).map(service => service.id)) || scope.typeId !== a.typeId
      || scope.address !== (a.serviceAddress ?? undefined))) deny('stale_slot');
    const policy = await this.policy(scope.serviceIds, scope.typeId);
    this.checkLocation(policy.services, scope.location);
    const interval = validateSlot(policy.scheduling, policy.selected, row.startTime, this.now());
    if (+interval.end !== +row.endTime) deny('stale_slot');
    return { row, scope, ...policy, interval };
  }
  private async estimate(id: string | undefined, scope: Scope, t: PublishedAppointmentType) {
    if (!t.estimate_required) return;
    if (!id) deny('missing_information', 'estimate_id');
    const row = await this.db.estimate.findFirst({ where: { id, ...this.binding() }, include: { context: { include: { services: true } } } });
    const area = scope.location && this.business.publication?.serviceAreaCheck && this.areaSecret ? pricingAreaFingerprint(this.areaSecret, this.business.id, this.context.callId, scope.location) : null;
    if (!row || row.context.areaFingerprint !== area || !sameIds(scope.serviceIds, row.context.services.map(s => s.serviceId))) deny('policy_restriction', 'estimate_scope');
  }
  private owner(id: string) { return { id, businessId: this.business.id, callLogId: this.callLogId }; }
  private locationLabel(type: PublishedAppointmentType, address?: string) {
    return (type.location === 'at_business' ? this.business.address : type.location === 'on_site' ? address : undefined) || undefined;
  }

  private view(action: AppointmentAction): Outcome {
    return action.outcome ? outcome.parse(action.outcome) : { status: 'operation_pending' };
  }

  async write(input: WriteInput, allowNew: boolean): Promise<Outcome> {
    const { kind, request_id, ...args } = input;
    const binding = this.binding();
    const owner = { businessId: binding.businessId, callLogId: binding.callLogId };
    const requestId = directRequestId(kind, request_id);
    const payloadFingerprint = fingerprint(args);
    const authorization = input.kind === 'CREATE_APPOINTMENT' ? input.authorization : input.appointment_ref.authorization;
    const existing = await this.db.appointmentAction.findUnique({
      where: { businessId_callLogId_requestId: { ...owner, requestId } },
    });
    if (existing && existing.fingerprint !== payloadFingerprint) throw requestConflict();
    const grant = authorization || this.business.publication?.verificationRequired || existing?.grantId
      ? await this.grant(authorization, undefined, grantScope(kind)) : null;
    if (existing) {
      if (existing.grantId && existing.grantId !== grant?.id) deny('verification_required');
      return this.status(existing.id, true);
    }
    if (!allowNew) deny('stale_action');
    if (!this.business.calendarId) throw calendarUnavailable();

    const ref = input.kind === 'CREATE_APPOINTMENT' ? undefined : input.appointment_ref;
    const target = ref ? await this.target(ref.appointment_id, (grant ?? deny('verification_required')).customerId) : undefined;
    const changeType = target && this.changePolicy(target, kind);
    if (target && target.revision !== ref!.revision) deny('stale_action');
    const s = input.kind === 'CANCEL_APPOINTMENT' ? undefined : await this.slot(input.slot_id, target);
    const type = s?.t ?? changeType!;
    if (input.kind === 'CREATE_APPOINTMENT') {
      if (grant && !await this.db.customer.findFirst({
        where: { id: grant.customerId, businessId: binding.businessId, phoneNumber: input.customer_phone },
      })) deny('verification_required');
      await this.estimate(input.estimate_id, s!.scope, type);
    }
    const services = target ? originalServices(target) : s!.services.map(service => ({ id: service.id, name: service.name }));
    const location = this.locationLabel(type, s?.scope.address ?? target?.serviceAddress ?? undefined);
    const subject = type.name + ' for ' + services.map(service => service.name).join(' and ');
    let action: string;
    if (input.kind === 'CREATE_APPOINTMENT') {
      action = 'book ' + subject + ' on ' + this.spokenTime(s!.row.startTime)
        + (location ? ' at ' + location : '') + ' for ' + input.customer_name + ' on ' + input.customer_phone;
    } else {
      action = (s ? 'move ' : 'cancel ') + subject + ' on ' + this.spokenTime(target!.startTime)
        + (target!.serviceAddress ? ' at ' + target!.serviceAddress : '') + (s ? ' to ' + this.spokenTime(s.row.startTime) : '');
    }
    const question = 'Should I ' + action + (type.fee_policy ? ', with this policy: ' + type.fee_policy : '') + '?';
    const confirmed = confirmationEvidence(this.context, question);
    if (!confirmed) return { status: 'confirmation_required', question };
    const evidence = digest(confirmed);
    if (await this.db.appointmentAction.findFirst({ where: { ...owner, kind, evidence } })) throw requestConflict();
    const pending = await this.db.appointmentAction.findFirst({
      where: { businessId: binding.businessId, state: { in: [...activeStates] },
        ...(target ? { appointmentId: target.id } : { callLogId: binding.callLogId, kind }) },
    });
    if (pending) {
      if (pending.callLogId === binding.callLogId) await this.status(pending.id, true);
      return { status: 'operation_pending' };
    }

    const padded = s ? reserved(s.scheduling, s.interval) : undefined;
    if (target && s && padded && (await occupied(this.store, this.calendar, s.scheduling, padded, target.bookingRequestId, target))
      .some(interval => overlaps(interval, padded))) return { status: 'booking_conflict' };
    let original: CalendarEvent | null = null;
    if (target) {
      original = await this.calendar.get(this.business, target.googleCalendarEventId);
      if (original && (!this.matches(original, target) || !original.etag || target.providerETag !== original.etag
        || +original.start !== +target.startTime || +original.end !== +target.endTime)) {
        deny('staff_review_required', 'calendar_event_changed');
      }
      if (!original && (s || !target.providerETag || !await this.calendar.absenceVerified?.(this.business, target.googleCalendarEventId))) {
        deny('staff_review_required', 'calendar_event_changed');
      }
      if (original && (s ? !this.calendar.move : !this.calendar.cancel)) deny('staff_review_required');
    }
    this.assertHeld();
    const journal = await this.db.appointmentAction.create({ data: {
      ...binding, kind, requestId, fingerprint: payloadFingerprint, state: 'EXECUTING', evidence,
      payload: json({ typeId: type.appointment_type_id, typeName: type.name, services,
        calendarId: this.business.calendarId, googleSubject: this.business.googleSubject ?? null }),
      appointmentId: target?.id, appointmentRevision: target?.revision,
      providerETag: original?.etag, slotId: s?.row.id, grantId: grant?.id,
      reservedStart: padded?.start, reservedEnd: padded?.end,
      expiresAt: s?.row.expiresAt ?? this.now(),
    } });
    try {
      this.assertHeld();
      if (input.kind === 'CREATE_APPOINTMENT' && s) {
        await this.bookings.createLocked({
          business_id: binding.businessId, booking_request_id: journal.id, service_id: s.selected.id,
          customer_name: input.customer_name, customer_phone: input.customer_phone, service_address: s.scope.address ?? '',
          calendar_location: location, problem_description: type.name, appointment_start: s.row.startTime.toISOString(),
        }, this.business, this.context, this.assertHeld, s.selected);
        return this.view(await this.db.appointmentAction.findUniqueOrThrow({ where: { id: journal.id } }));
      }
      if (!target) deny('stale_action');
      if (s) {
        if (!original || !this.calendar.move) deny('staff_review_required');
        const event = await this.calendar.move(this.business, original, s.interval, journal.id);
        if (!this.matches(event, target) || event.operationId !== journal.id || +event.start !== +s.interval.start
          || +event.end !== +s.interval.end) throw calendarUnavailable();
        return await this.commitChange(journal, target, event, 'updated');
      }
      if (original) await this.calendar.cancel!(this.business, original);
      return await this.commitChange(journal, target, null, original ? 'deleted' : 'verified_absent');
    } catch (error) {
      if (kind === 'CREATE_APPOINTMENT' && error instanceof AppError
        && ['CALENDAR_UNAVAILABLE', 'SLOT_UNAVAILABLE'].includes(error.code)) {
        return this.finish(journal, { status: error.code === 'SLOT_UNAVAILABLE' ? 'booking_conflict' : 'provider_unavailable' }, 'FAILED');
      }
      return this.finish(journal, { status: 'operation_pending' }, 'UNCERTAIN');
    }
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
      await tx.appointmentChange.create({
        data: {
          businessId: this.business.id,
          appointmentId: a.id,
          actionId: action.id,
          revision,
          before: snapshot(a),
          after: snapshot(updated),
          providerOutcome,
          notificationIntent: 'none'
        }
      });
    });
    return result;
  }
  async status(id: string, recheckReviewed = false): Promise<Outcome> {
    const a = await this.db.appointmentAction.findFirst({ where: this.owner(id) });
    if (!a) deny('stale_action');
    if (a.state !== 'UNCERTAIN' && a.state !== 'EXECUTING' && !(recheckReviewed && a.state === 'REVIEW' && a.evidence)) return this.view(a);
    const p = frozenPayload.parse(a.payload);
    if (p.calendarId !== this.business.calendarId || p.googleSubject !== (this.business.googleSubject ?? null)) {
      return { status: 'operation_pending', reason: 'original_calendar_unavailable' };
    }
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
          return this.finish(a, { status: 'operation_pending' }, 'UNCERTAIN');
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
      return this.finish(a, { status: 'operation_pending' }, 'UNCERTAIN');
    } catch { return { status: 'operation_pending' }; }
  }
}
