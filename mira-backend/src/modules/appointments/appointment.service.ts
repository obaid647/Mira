import { DateTime } from 'luxon';
import type { Appointment, Attempt, BookingInput, BookingLock, Business, CallBookingInput, CallContext, Store } from '../../types/domain.js';
import type { Calendar, CalendarEvent } from '../../integrations/google-calendar/calendar.types.js';
import { CalendarWriteError } from '../../integrations/google-calendar/calendar.errors.js';
import { AppError, calendarUnavailable, slotUnavailable } from '../../utils/errors.js';
import { eventId, fingerprint, retellBookingPrefix } from '../../utils/identity.js';
import { bookingSchema, callBookingSchema } from './appointment.schema.js';
import { requireBusiness } from '../businesses/business.service.js';
import { requireService, type BookableService } from '../services/service.service.js';
import { requireCurrentConfiguration } from '../configuration/configuration.policy.js';
import { occupied, overlaps, reserved, validateSlot } from './availability.service.js';
import type { BookingNotifications } from '../notifications/notification.service.js';

const recoveryError = () => new AppError('BOOKING_RECONCILIATION_REQUIRED', 'I cannot confirm that booking yet. Please leave a message for follow-up.', 503);
export function bookingLocationMatches(event: CalendarEvent, attempt: Attempt): boolean {
  const expected = attempt.snapshot.calendar_location;
  return expected === undefined || (event.location ?? '') === expected;
}

export class AppointmentService {
  constructor(private store: Store, private calendar: Calendar, private lock: BookingLock, private now: () => Date, private notifications?: BookingNotifications) {}
  private wakeNotifications() {
    // Notification work must never change a successful booking result.
    try { this.notifications?.wake(); } catch { /* The durable pending row is picked up by the next scan. */ }
  }
  private confirmation(a: Appointment, b: Business) {
    return { success: true, appointment_id: a.id, booking_request_id: a.bookingRequestId, status: 'confirmed', appointment_start: DateTime.fromJSDate(a.startTime, { zone: b.timezone }).toISO(),
      message: 'Appointment successfully created.', is_sample_data: b.isSampleData };
  }
  private verifyEvent(event: CalendarEvent, a: Attempt) {
    if (event.id !== a.eventId || event.status !== 'confirmed' || event.businessId !== a.businessId || event.bookingRequestId !== a.bookingRequestId
      || event.fingerprint !== a.fingerprint || event.start.getTime() !== a.startTime.getTime() || event.end.getTime() !== a.endTime.getTime()
      || !bookingLocationMatches(event, a)) throw recoveryError();
  }
  private verifyAttempt(a: Attempt, b: Business, fp: string, context?: CallContext) {
    if (a.businessId !== b.id || a.fingerprint !== fp || a.retellCallId !== (context?.callId ?? null)) throw new AppError('IDEMPOTENCY_CONFLICT', 'Please use a new identifier for a different booking attempt.', 409);
    if (a.state !== 'CONFIRMED' && (a.calendarId !== b.calendarId || a.googleSubject !== b.googleSubject)) throw recoveryError();
  }
  private async callInput(input: CallBookingInput, b: Business, context: CallContext): Promise<BookingInput> {
    // Called under the business lock. The existing journal is the durable counter.
    const attempts = await this.store.callBookingAttempts(b.id, context.callId);
    for (const a of attempts) {
      // Reuse historical attempts too: a delayed retry must not become a new booking.
      const candidate = { ...input, booking_request_id: a.bookingRequestId };
      if (fingerprint(candidate) === a.fingerprint) return candidate;
    }
    if (attempts.some(a => a.state !== 'FAILED')) {
      throw new AppError('IDEMPOTENCY_CONFLICT', 'A booking already exists or needs follow-up for this call. Please leave a message.', 409);
    }
    const prefix = retellBookingPrefix(b.id, context.callId);
    let counter = 0;
    for (const a of attempts) {
      if (!a.bookingRequestId.startsWith(prefix)) continue; // Support journals created before server allocation.
      const suffix = a.bookingRequestId.slice(prefix.length);
      const value = Number(suffix);
      if (!/^[1-9]\d*$/.test(suffix) || !Number.isSafeInteger(value)) throw recoveryError();
      counter = Math.max(counter, value);
    }
    if (!Number.isSafeInteger(counter + 1)) throw recoveryError();
    return { ...input, booking_request_id: prefix + (counter + 1) };
  }
  async create(input: BookingInput | CallBookingInput, context?: CallContext) {
    const result = await this.createBooking(input, context);
    this.wakeNotifications();
    return result;
  }
  private async createBooking(input: BookingInput | CallBookingInput, context?: CallContext) {
    return this.lock.withBusinessLock(input.business_id, async (_assertHeld, calendarLock) => this.createForBusiness(input, context, calendarLock));
  }
  private async createForBusiness(input: BookingInput | CallBookingInput, context: CallContext | undefined, calendarLock: <R>(calendarId: string, fn: (assertHeld: () => void) => Promise<R>) => Promise<R>) {
    if (context) {
      const parsed = callBookingSchema.parse(input);
      const normalized = { ...parsed, appointment_start: new Date(parsed.appointment_start).toISOString() };
      const b = await requireBusiness(this.store, normalized.business_id);
      requireCurrentConfiguration(b, context.configurationVersionId, context.publicationRevision);
      if (!b.calendarId) {
        const assigned = await this.callInput(normalized, b, context);
        const existing = await this.store.attempt(assigned.booking_request_id, b.id);
        if (existing?.state === 'CONFIRMED') {
          this.verifyAttempt(existing, b, fingerprint(assigned), context);
          const appointment = await this.store.appointment(existing.bookingRequestId, b.id);
          if (!appointment) throw recoveryError();
          return this.confirmation(appointment, b);
        }
        await requireService(this.store, b.id, normalized.service_id, context.configurationVersionId);
        throw calendarUnavailable();
      }
      return calendarLock(b.calendarId, async assertHeld => {
        const assigned = await this.callInput(normalized, b, context);
        assertHeld();
        return this.createLocked(assigned, b, context, assertHeld);
      });
    }
    // Internal booking callers supply their own tenant-scoped request IDs.
    const parsed = bookingSchema.parse(input);
    const normalized = { ...parsed, appointment_start: new Date(parsed.appointment_start).toISOString() };
    const fp = fingerprint(normalized);
    const b = await requireBusiness(this.store, normalized.business_id);
    const existing = await this.store.attempt(normalized.booking_request_id, b.id);
    if (existing) {
      this.verifyAttempt(existing, b, fp, context);
      if (existing.state === 'CONFIRMED') {
        const appointment = await this.store.appointment(existing.bookingRequestId, b.id);
        if (!appointment) throw recoveryError();
        return this.confirmation(appointment, b);
      }
    }
    if (!b.calendarId) throw calendarUnavailable();
    return calendarLock(b.calendarId, assertHeld => this.createLocked(normalized, b, undefined, assertHeld));
  }
  async createLocked(input: BookingInput, b: Business, context: CallContext | undefined, assertHeld: () => void, selected?: BookableService) {
    const fp = fingerprint(input);
    let a = await this.store.attempt(input.booking_request_id, b.id);
    if (a) {
      this.verifyAttempt(a, b, fp, context);
      if (a.state === 'CONFIRMED') {
        const appointment = await this.store.appointment(a.bookingRequestId, b.id);
        if (!appointment) throw recoveryError();
        return this.confirmation(appointment, b);
      }
      if (a.state === 'FAILED') throw new AppError(a.failureCode ?? 'BOOKING_FAILED', 'That booking attempt failed. Please select a time and start a new attempt.', a.failureCode === 'SLOT_UNAVAILABLE' ? 409 : 503);
    }
    const s = selected ?? await requireService(this.store, b.id, input.service_id, context?.configurationVersionId);
    const scheduling = { ...b, ...s.bookingPolicy };
    if (!a) {
      const slot = validateSlot(scheduling, s, new Date(input.appointment_start), this.now());
      const padded = reserved(scheduling, slot);
      assertHeld();
      a = await this.store.prepare({ bookingRequestId: input.booking_request_id, businessId: b.id, serviceId: s.id,
        calendarId: b.calendarId!, googleSubject: b.googleSubject, eventId: eventId(b.id, input.booking_request_id), fingerprint: fp, snapshot: input,
        startTime: slot.start, endTime: slot.end, reservedStart: padded.start, reservedEnd: padded.end, retellCallId: context?.callId ?? null }, context);
    }
    const appointment = await this.execute(scheduling, s, a, assertHeld);
    return this.confirmation(appointment, b);
  }
  private async execute(b: Business, s: BookableService, a: Attempt, assertHeld: () => void): Promise<Appointment> {
    // INSERTING survives a process crash or lost insert response. Resolve its event first.
    if (a.state === 'INSERTING') {
      let found: CalendarEvent | null;
      try { found = await this.calendar.get(b, a.eventId); } catch { throw recoveryError(); }
      assertHeld();
      if (found) {
        this.verifyEvent(found, a);
        try { return await this.store.confirm(a, this.notifications?.enabled, found.etag); } catch { throw recoveryError(); }
      }
    }
    // A changed business/service configuration must not change an existing recovery snapshot.
    const uncertain = a.state === 'INSERTING';
    try {
      const slot = validateSlot(b, s, a.startTime, this.now());
      const padded = reserved(b, slot);
      if (slot.end.getTime() !== a.endTime.getTime() || padded.start.getTime() !== a.reservedStart.getTime() || padded.end.getTime() !== a.reservedEnd.getTime()) throw recoveryError();
      const busy = await occupied(this.store,this.calendar,b,padded,a.bookingRequestId);
      assertHeld();
      if (busy.some(v => overlaps(padded, v))) throw slotUnavailable();
    } catch (error) {
      // Never free an uncertain insert reservation merely because a subsequent GET returned 404.
      if (uncertain) throw recoveryError();
      await this.store.markAttempt(a.bookingRequestId, b.id, 'FAILED', error instanceof AppError ? error.code : 'BOOKING_FAILED');
      throw error;
    }
    assertHeld();
    await this.store.markAttempt(a.bookingRequestId, b.id, 'INSERTING');
    assertHeld();
    let event: CalendarEvent;
    try { event = await this.calendar.insert(b, s, a); }
    catch (error) {
      if (!uncertain && error instanceof CalendarWriteError && error.definitive) {
        await this.store.markAttempt(a.bookingRequestId, b.id, 'FAILED', error.code);
        throw error;
      }
      throw recoveryError();
    }
    assertHeld();
    this.verifyEvent(event, a);
    try { return await this.store.confirm(a, this.notifications?.enabled, event.etag); } catch { throw recoveryError(); }
  }
  async reconcile(a: Attempt) {
    await this.lock.withBusinessLock(a.businessId, async (_assertHeld, calendarLock) => {
      const b = await requireBusiness(this.store, a.businessId);
      if (b.calendarId !== a.calendarId || a.googleSubject !== b.googleSubject) throw recoveryError();
      await calendarLock(a.calendarId, async assertHeld => {
        const current = await this.store.attempt(a.bookingRequestId, b.id);
        if (!current || current.state === 'FAILED' || current.state === 'CONFIRMED') return;
        if (current.googleSubject !== b.googleSubject || current.calendarId !== b.calendarId) throw recoveryError();
        // Recover a created event even if the service was disabled later.
        if (current.state === 'INSERTING') {
          const found = await this.calendar.get(b, current.eventId);
          assertHeld();
          if (found) { this.verifyEvent(found, current); await this.store.confirm(current, this.notifications?.enabled); return; }
        }
        const service = await requireService(this.store, b.id, current.serviceId);
        await this.execute({ ...b, ...service.bookingPolicy }, service, current, assertHeld);
      });
    });
    this.wakeNotifications();
  }
}
