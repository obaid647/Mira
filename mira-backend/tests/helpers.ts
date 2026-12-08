import { createHmac, randomUUID } from 'node:crypto';
import request from 'supertest';
import type { createApp } from '../src/app.js';
import { demoBusiness, demoServices } from '../prisma/demo-data.js';
import type { Appointment, Attempt, BookingInput, BookingLock, Business, CallContext, Interval, KnowledgeEntry, KnowledgeGapRecord, LeadInput, Publication, Service, Store, WebhookUpdate } from '../src/types/domain.js';
import type { Calendar, CalendarEvent } from '../src/integrations/google-calendar/calendar.types.js';
import { overlaps } from '../src/modules/appointments/availability.service.js';
import { AppError } from '../src/utils/errors.js';
import { parseEnv } from '../src/config/env.js';
import { bookingSms } from '../src/modules/notifications/booking-sms.js';
import type { NotificationStore, PendingSms, SmsResult } from '../src/modules/notifications/notification.repository.js';
import { secretHash } from '../src/middleware/auth.js';
export const now = () => new Date('2026-10-11T12:00:00Z');
export const testEnv = () => ({ ...parseEnv({ NODE_ENV: 'test', CONFIGURATION_ENVIRONMENT: 'sandbox', OPERATOR_API_KEY: 'test-operator-key-that-is-long-enough-123456', DATABASE_URL: 'postgresql://localhost:5432/mira', DATABASE_SSL: 'false', RETELL_API_KEY: 'test-retell-key', LOG_LEVEL: 'silent' }), API_KEY: 'test-api-key-that-is-long-enough-123456' });
export const booking = (overrides: Partial<BookingInput> = {}): BookingInput => ({ business_id: 'demo-business', service_id: 'pipe-repair', customer_name: 'Sample Caller', customer_phone: '+15195550123', service_address: '123 Sample Street, Cambridge, ON', appointment_start: '2026-10-12T09:00:00-04:00', problem_description: 'Basement pipe leaking', booking_request_id: 'call-test:booking:1', sms_consent: false, ...overrides });
export function callBooking(overrides?: Partial<BookingInput>) {
  const { business_id: _business, booking_request_id: _request, ...args } = booking(overrides);
  return args;
}
export const signedTool = (app: ReturnType<typeof createApp>, name: string, args: object = {}, overrides: { key?: string; call?: object } = {}) => {
  const time = Date.now();
  const raw = JSON.stringify({ name, args, call: { call_id: 'call-test', agent_id: 'agent-demo', call_type: 'web_call', ...overrides.call } });
  const signature = 'v=' + time + ',d=' + createHmac('sha256', testEnv().RETELL_API_KEY!).update(raw + time).digest('hex');
  return request(app).post('/api/retell/' + name.replaceAll('_', '-')).set('x-api-key', overrides.key ?? testEnv().API_KEY)
    .set('x-retell-signature', signature).set('Content-Type', 'application/json').send(raw);
};
export const publication = (id: string): Publication => ({ versionId: id + '-v1', revision: 1, fixture: true,
  leadCapture: true, directBooking: true, serviceAreaCheck: false, areas: [], appointmentTypes: [{appointment_type_id:'DIRECT',name:'Visit',purpose:'direct',location:'on_site',duration_minutes:60,sourceRow:2,ai_bookable:true,staff_review_required:false}] });
export class MemoryStore implements Store, NotificationStore {
  notifications = new Map<string, PendingSms & { appointmentId: string; retellCallId: string | null; state: 'PENDING' | 'CLAIMED' | SmsResult['state']; twilioSid?: string; errorCode?: string }>();
  businesses = new Map<string, Business>([['demo-business', { ...demoBusiness('demo-business', 'sample-calendar', 'agent-demo'), publication: publication('demo-business') }]]);
  serviceRecords:Service[] = demoServices().map(s=>({...s,profile:{externalId:s.id,sourceRow:2,appointmentTypeIds:['DIRECT']}}));
  knowledgeRecords: (KnowledgeEntry & { businessId: string; versionId: string })[] = [];
  gaps = new Map<string, KnowledgeGapRecord>();
  attempts = new Map<string, Attempt>(); appointments = new Map<string, Appointment>();
  customers = new Map<string, { id: string; name: string; phone: string }>();
  leads = new Map<string, { id: string; fingerprint: string; input: LeadInput; callId: string | null }>();
  calls = new Map<string, WebhookUpdate & { appointmentId?: string }>(); receipts = new Set<string>();
  credentials = new Map([[secretHash(testEnv().API_KEY), { id: 'test-key', businessId: 'demo-business', kind: 'tools', revokedAt: null as Date | null }]]);
  numbers = new Map<string, string>(); loadedCalls = new Map<string, { businessId: string; versionId?: string; revision?: number }>();
  async ping() {}
  async business(id: string) { return this.businesses.get(id) ?? null; }
  async businessByAgent(id: string) { return [...this.businesses.values()].find(b => b.retellAgentId === id) ?? null; }
  async businessByNumber(number: string) { return this.businesses.get(this.numbers.get(number) ?? '') ?? null; }
  async apiCredential(hash: string) { return this.credentials.get(hash) ?? null; }
  async callContext(businessId: string, context: CallContext, loaded = false) {
    const existing = this.loadedCalls.get(context.callId);
    const owner = existing?.businessId ?? this.calls.get(context.callId)?.businessId;
    if (owner && owner !== businessId) throw new AppError('UNAUTHORIZED', 'Wrong business.', 401);
    if (loaded) this.loadedCalls.set(context.callId, { businessId, versionId: context.configurationVersionId, revision: context.publicationRevision });
    return loaded || (existing?.businessId === businessId && existing.versionId === context.configurationVersionId
      && existing.revision === context.publicationRevision);
  }
  async publicationIsCurrent(businessId: string, versionId: string, revision: number) {
    const publication = this.businesses.get(businessId)?.publication;
    return publication?.versionId === versionId && publication.revision === revision;
  }
  async knowledgeEntries(businessId: string, versionId: string, serviceIds: readonly string[]) {
    return this.knowledgeRecords.filter(row => row.businessId === businessId && row.versionId === versionId
      && (!row.serviceId || serviceIds.includes(row.serviceId)));
  }
  async hasKnowledge(businessId: string, versionId: string) {
    return this.knowledgeRecords.some(row => row.businessId === businessId && row.versionId === versionId
      && (!row.serviceId || this.serviceRecords.some(service => service.id === row.serviceId && service.businessId === businessId && service.active)));
  }
  async recordKnowledgeGap(gap: KnowledgeGapRecord) {
    this.gaps.set(this.key(gap.businessId, gap.fingerprint), gap);
  }
  async services(businessId: string) { return this.serviceRecords.filter(s => s.businessId === businessId); }
  async service(businessId: string, id: string) { return this.serviceRecords.find(s => s.businessId === businessId && s.id === id) ?? null; }
  async attempt(id: string, businessId: string) { const a = this.attempts.get(this.key(businessId, id)); return a ? { ...a } : null; }
  private key(businessId: string, id: string) { return businessId === 'demo-business' ? id : JSON.stringify([businessId, id]); }
  async callBookingAttempts(businessId: string, callId: string) { return [...this.attempts.values()].filter(a => a.businessId === businessId && a.retellCallId === callId).map(a => ({ ...a })); }
  async appointment(id: string, businessId: string) { return this.appointments.get(this.key(businessId, id)) ?? null; }
  async prepare(a: Omit<Attempt, 'customerId' | 'state' | 'failureCode'>, _context?: CallContext) {
    const key = a.businessId + ':' + a.snapshot.customer_phone;
    let customer = this.customers.get(key);
    if (!customer) { customer = { id: randomUUID(), name: a.snapshot.customer_name, phone: a.snapshot.customer_phone }; this.customers.set(key, customer); }
    const attempt: Attempt = { ...a, customerId: customer.id, state: 'PREPARED', failureCode: null };
    this.attempts.set(this.key(a.businessId, a.bookingRequestId), attempt);
    return { ...attempt };
  }
  async markAttempt(id: string, businessId: string, state: Attempt['state'], failureCode?: string) { Object.assign(this.attempts.get(this.key(businessId, id))!, { state, failureCode: failureCode ?? null }); }
  async confirm(a: Attempt, queueSms = false) {
    const existing = this.appointments.get(this.key(a.businessId, a.bookingRequestId));
    if (existing) return existing;
    const appointment = { id: randomUUID(), businessId: a.businessId, customerId: a.customerId, bookingRequestId: a.bookingRequestId, googleCalendarEventId: a.eventId, startTime: a.startTime, endTime: a.endTime, retellCallId: a.retellCallId };
    this.appointments.set(this.key(a.businessId, a.bookingRequestId), appointment);
    await this.markAttempt(a.bookingRequestId, a.businessId, 'CONFIRMED');
    if (queueSms && a.snapshot.sms_consent) {
      const id = randomUUID();
      this.notifications.set(id, { id, appointmentId: appointment.id, recipient: a.snapshot.customer_phone,
        body: bookingSms(this.businesses.get(a.businessId)!, this.serviceRecords.find(s => s.id === a.serviceId)!.name, a.startTime),
        retellCallId: a.retellCallId, state: 'PENDING' });
    }
    return appointment;
  }
  async claimNext() {
    const row = [...this.notifications.values()].find(n => n.state === 'PENDING' && (!n.retellCallId || (this.calls.get(n.retellCallId)?.rank ?? 0) >= 2));
    if (!row) return null;
    row.state = 'CLAIMED';
    return { ...row };
  }
  async complete(id: string, result: SmsResult) { Object.assign(this.notifications.get(id)!, result); }
  async reservations(businessId: string, calendarId: string, range: Interval, exclude?: string) { return [...this.attempts.values()].filter(a => a.businessId === businessId && a.calendarId === calendarId && a.bookingRequestId !== exclude && a.state !== 'FAILED').map(a => ({ start: a.reservedStart, end: a.reservedEnd })).filter(a => overlaps(a, range)); }
  async unresolved(businessId: string) { return [...this.attempts.values()].filter(a => a.businessId === businessId && (a.state === 'PREPARED' || a.state === 'INSERTING')); }
  async createLead(input: LeadInput, fingerprint: string, context?: CallContext, allowNew = true) {
    const key = this.key(input.business_id, input.lead_request_id), existing = this.leads.get(key);
    if (existing) { if (existing.fingerprint !== fingerprint || existing.callId !== (context?.callId ?? null)) throw new AppError('IDEMPOTENCY_CONFLICT', 'Conflicting request.', 409); return { id: existing.id }; }
    if (!allowNew) throw new AppError('CAPABILITY_UNAVAILABLE', 'Lead capture is unavailable for this business.', 409);
    const lead = { id: randomUUID(), fingerprint, input, callId: context?.callId ?? null }; this.leads.set(key, lead); return { id: lead.id };
  }
  async recordWebhook(u: WebhookUpdate) {
    if ((this.calls.get(u.callId)?.businessId ?? u.businessId) !== u.businessId) throw new AppError('UNAUTHORIZED', 'Wrong call owner.', 401);
    const key = u.event + ':' + u.callId;
    if (this.receipts.has(key)) return;
    this.receipts.add(key);
    const current = this.calls.get(u.callId);
    this.calls.set(u.callId, current && current.rank > u.rank ? { ...current, startedAt: current.startedAt ?? u.startedAt } : { ...current, ...u });
  }
}
export class FakeCalendar implements Calendar {
  busyIntervals: Interval[] = []; events = new Map<string, CalendarEvent>(); inserts = 0;
  async busy(b: Business, range: Interval) { return [...this.busyIntervals, ...[...this.events.values()].filter(e => e.businessId === b.id)].filter(i => overlaps(i, range)).map(i => ({ start: i.start, end: i.end })); }
  async insert(_b: Business, _s: unknown, a: Attempt) {
    const existing = this.events.get(a.eventId); if (existing) return existing;
    this.inserts++;
    const event = { etag:randomUUID(),id: a.eventId, start: a.startTime, end: a.endTime, status: 'confirmed', location: a.snapshot.calendar_location ?? a.snapshot.service_address, bookingRequestId: a.bookingRequestId, fingerprint: a.fingerprint, businessId: a.businessId };
    this.events.set(a.eventId, event); return event;
  }
  async get(b: Business, id: string) { const event=this.events.get(id); return event?.businessId===b.id?event:null; }
  async busyExcept(b:Business,range:Interval,id:string) {
    return [...this.busyIntervals,...[...this.events.values()].filter(e=>e.businessId===b.id && e.id!==id)].filter(v=>overlaps(v,range));
  }
  async move(b:Business,event:CalendarEvent,range:Interval,operationId:string) {
    const current=await this.get(b,event.id);
    if (!current || current.etag!==event.etag) throw new Error('precondition');
    const moved={...current,...range,operationId,etag:randomUUID()}; this.events.set(event.id,moved);return moved;
  }
  async cancel(b:Business,event:CalendarEvent) {
    const current=await this.get(b,event.id);
    if (!current || current.etag!==event.etag) throw new Error('precondition');
    this.events.delete(event.id);
  }
  async absenceVerified(b:Business,id:string) {return !await this.get(b,id);}
}
export class MemoryLock implements BookingLock {
  private tails = new Map<string, Promise<void>>();
  async withBusinessLock<T>(businessId: string, operation: (assertHeld: () => void, calendarLock: <R>(calendarId: string, fn: (assertHeld: () => void) => Promise<R>) => Promise<R>) => Promise<T>) {
    return this.withLock('business:' + businessId, assertHeld => operation(assertHeld, (calendarId, fn) => this.withLock(calendarId, fn)));
  }
  async withLock<T>(id: string, operation: (assertHeld: () => void) => Promise<T>): Promise<T> {
    const previous = this.tails.get(id) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>(resolve => { release = resolve; }); this.tails.set(id, tail);
    await previous;
    try { return await operation(() => {}); } finally { release(); if (this.tails.get(id) === tail) this.tails.delete(id); }
  }
}
