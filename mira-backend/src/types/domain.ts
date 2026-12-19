import type { PublishedPricing } from '../modules/pricing/pricing.policy.js';

export interface HoursRange { open: string; close: string }
export type Hours = Record<string, HoursRange[]>;
export type ServiceAreaRule = {
  area_id: string; country: string; region?: string; city?: string; postal_prefix?: string;
  supported: boolean; service_ids: string[]; sourceRow: number;
};
export type PublishedAppointmentType = {
  appointment_type_id: string; name: string; purpose: 'direct' | 'assessment';
  location: 'on_site' | 'at_business' | 'remote'; duration_minutes: number; sourceRow: number;
  ai_bookable?: boolean; staff_review_required?: boolean; calendar_ref?: string; fee_policy?: string;
  buffer_before_minutes?: number; buffer_after_minutes?: number; lead_time_minutes?: number;
  estimate_required?: boolean; cancel_allowed?: boolean; reschedule_allowed?: boolean; cancel_notice_minutes?: number; reschedule_notice_minutes?: number;
};
export interface Publication {
  versionId: string; revision: number; knowledgeVersion?: string; fixture: boolean;
  publicEmail?: string; marketingEmail?: string; leadCapture: boolean; directBooking: boolean;
  communications?: {
    smsUpdates: boolean; reminders: boolean; reminderLeadMinutes: number;
    staffFollowUp: boolean; staffDestinations: string[]; staffTerm?: string; callbackWithinMinutes?: number;
    transfer: boolean; transferPhone?: string; marketingRedirection: boolean;
  };
  verificationRequired?: boolean; serviceAreaCheck: boolean; areas: ServiceAreaRule[]; appointmentTypes: PublishedAppointmentType[];
  pricing?: PublishedPricing;
}
export interface Business {
  id: string; name: string; phoneNumber: string; address: string; timezone: string;
  operatingHours: Hours; serviceArea: string[]; policies: Record<string, string>;
  calendarId: string | null; retellAgentId: string | null; isSampleData: boolean;
  receptionistInstructions?: string; googleSubject?: string | null;
  minimumNoticeMinutes: number; bufferBeforeMinutes: number; bufferAfterMinutes: number;
  bookingHorizonDays: number; slotIntervalMinutes: number;
  publication?: Publication;
}
export type BookingPolicy = Pick<Business, 'minimumNoticeMinutes' | 'bufferBeforeMinutes' | 'bufferAfterMinutes'>;
export interface Service {
  id: string; businessId: string; name: string; description: string; aliases: string[];
  durationMinutes: number | null; active: boolean; emergencyEligible: boolean; bookingPolicy?: BookingPolicy;
  profile?: { appointmentTypeIds?: string[]; externalId: string; sourceRow: number; inclusions?: string; exclusions?: string; restrictions?: string;
    estimatesEnabled?: boolean; manualQuoteRequired?: boolean };
}
export type TranscriptDelivery = { interrupted?: boolean; backchannel?: boolean; start?: number; end?: number };
export interface CallContext {
  turns?: { role: 'agent' | 'user'; content: string }[];
  turnDelivery?: TranscriptDelivery[] | null;
  callId: string; agentId: string; callerNumber?: string; inboundPhone?: boolean; configurationVersionId?: string; publicationRevision?: number;
}
export interface KnowledgeEntry {
  questionId: string; question: string; questionAliases: string[]; answer: string; section: string; paragraph: number; serviceId: string | null;
}
export type KnowledgeGapReason = 'MISSING' | 'CONFLICT' | 'UNAVAILABLE' | 'UNSUPPORTED';
export interface KnowledgeGapRecord {
  businessId: string; versionId: string; serviceId: string | null; reason: KnowledgeGapReason;
  questionSummary: string | null; fingerprint: string;
}
export interface BookingInput {
  business_id: string; service_id: string; customer_name: string; customer_phone: string;
  service_address: string; appointment_start: string; problem_description: string;
  booking_request_id: string; calendar_location?: string;
}
export type CallBookingInput = Omit<BookingInput, 'booking_request_id'>;
export interface Interval { start: Date; end: Date }
export interface Attempt {
  bookingRequestId: string; businessId: string; customerId: string; serviceId: string;
  calendarId: string; eventId: string; fingerprint: string; snapshot: BookingInput;
  googleSubject?: string | null;
  startTime: Date; endTime: Date; reservedStart: Date; reservedEnd: Date;
  retellCallId: string | null; state: 'PREPARED' | 'INSERTING' | 'CONFIRMED' | 'FAILED'; failureCode: string | null;
}
export interface Appointment {
  id: string; businessId: string; customerId: string; bookingRequestId: string;
  googleCalendarEventId: string; startTime: Date; endTime: Date; retellCallId: string | null;
}
export interface WebhookUpdate {
  event: 'call_started' | 'call_ended' | 'call_analyzed'; businessId: string; callId: string;
  callerNumber?: string; status: string; rank: number; startedAt?: Date; endedAt?: Date;
  summary?: string; failureDetails?: Record<string, string>;
  transcript?: string; recordingUrl?: string;
}
export interface Store {
  ping(): Promise<void>;
  business(id: string): Promise<Business | null>;
  businessByAgent(agentId: string): Promise<Business | null>;
  businessIdByNumber(number: string): Promise<string | null>;
  apiCredential(hash: string): Promise<{ id: string; businessId: string; kind: string; revokedAt: Date | null } | null>;
  callContext(businessId: string, context: CallContext, loaded?: boolean): Promise<boolean>;
  publicationIsCurrent(businessId: string, versionId: string, revision: number): Promise<boolean>;
  knowledgeEntries(businessId: string, versionId: string, serviceIds: readonly string[]): Promise<KnowledgeEntry[]>;
  hasKnowledge(businessId: string, versionId: string): Promise<boolean>;
  recordKnowledgeGap(gap: KnowledgeGapRecord): Promise<void>;
  services(businessId: string, versionId?: string): Promise<Service[]>;
  service(businessId: string, id: string, versionId?: string): Promise<Service | null>;
  attempt(id: string, businessId: string): Promise<Attempt | null>;
  callBookingAttempts(businessId: string, callId: string): Promise<Attempt[]>;
  appointment(id: string, businessId: string): Promise<Appointment | null>;
  prepare(attempt: Omit<Attempt, 'customerId' | 'state' | 'failureCode'>, context?: CallContext): Promise<Attempt>;
  markAttempt(id: string, businessId: string, state: Attempt['state'], failureCode?: string): Promise<void>;
  confirm(attempt: Attempt, providerETag?: string, now?: Date): Promise<Appointment>;
  reservations(businessId: string, calendarId: string, range: Interval, excludeRequestId?: string): Promise<Interval[]>;
  unresolved(businessId: string): Promise<Attempt[]>;
  recordWebhook(update: WebhookUpdate): Promise<void>;
}
export interface BookingLock {
  withLock<T>(calendarId: string, operation: (assertHeld: () => void) => Promise<T>): Promise<T>;
  withBusinessLock<T>(businessId: string, operation: (assertHeld: () => void, calendarLock: <R>(calendarId: string, fn: (assertHeld: () => void) => Promise<R>) => Promise<R>) => Promise<T>): Promise<T>;
}
