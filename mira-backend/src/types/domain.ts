export interface HoursRange { open: string; close: string }
export type Hours = Record<string, HoursRange[]>;
export interface Business {
  id: string; name: string; phoneNumber: string; address: string; timezone: string;
  operatingHours: Hours; serviceArea: string[]; policies: Record<string, string>;
  calendarId: string | null; retellAgentId: string | null; isSampleData: boolean;
  receptionistInstructions?: string; googleSubject?: string | null;
  minimumNoticeMinutes: number; bufferBeforeMinutes: number; bufferAfterMinutes: number;
  bookingHorizonDays: number; slotIntervalMinutes: number;
  publication?: { versionId: string; fixture: boolean; publicEmail?: string; marketingEmail?: string; leadCapture: boolean; directBooking: boolean };
}
export type BookingPolicy = Pick<Business, 'minimumNoticeMinutes' | 'bufferBeforeMinutes' | 'bufferAfterMinutes'>;
export interface Service {
  id: string; businessId: string; name: string; description: string; aliases: string[];
  durationMinutes: number | null; active: boolean; emergencyEligible: boolean; bookingPolicy?: BookingPolicy;
}
export interface CallContext { callId: string; agentId: string; callerNumber?: string; configurationVersionId?: string }
export interface BookingInput {
  business_id: string; service_id: string; customer_name: string; customer_phone: string;
  service_address: string; appointment_start: string; problem_description: string;
  booking_request_id: string; sms_consent: boolean;
}
export type CallBookingInput = Omit<BookingInput, 'booking_request_id'>;
export interface LeadInput {
  business_id: string; service_requested: string; notes: string; lead_request_id: string;
  caller_number?: string; customer_name?: string; urgency: 'unknown' | 'routine' | 'urgent';
}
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
  businessByNumber(number: string): Promise<Business | null>;
  apiCredential(hash: string): Promise<{ id: string; businessId: string; kind: string; revokedAt: Date | null } | null>;
  callContext(businessId: string, context: CallContext, loaded?: boolean): Promise<boolean>;
  services(businessId: string, versionId?: string): Promise<Service[]>;
  service(businessId: string, id: string, versionId?: string): Promise<Service | null>;
  attempt(id: string, businessId: string): Promise<Attempt | null>;
  callBookingAttempts(businessId: string, callId: string): Promise<Attempt[]>;
  appointment(id: string, businessId: string): Promise<Appointment | null>;
  prepare(attempt: Omit<Attempt, 'customerId' | 'state' | 'failureCode'>, context?: CallContext): Promise<Attempt>;
  markAttempt(id: string, businessId: string, state: Attempt['state'], failureCode?: string): Promise<void>;
  confirm(attempt: Attempt, queueSms?: boolean): Promise<Appointment>;
  reservations(businessId: string, calendarId: string, range: Interval, excludeRequestId?: string): Promise<Interval[]>;
  unresolved(businessId: string): Promise<Attempt[]>;
  createLead(input: LeadInput, fingerprint: string, context?: CallContext, allowNew?: boolean): Promise<{ id: string }>;
  recordWebhook(update: WebhookUpdate): Promise<void>;
}
export interface BookingLock {
  withLock<T>(calendarId: string, operation: (assertHeld: () => void) => Promise<T>): Promise<T>;
  withBusinessLock<T>(businessId: string, operation: (assertHeld: () => void, calendarLock: <R>(calendarId: string, fn: (assertHeld: () => void) => Promise<R>) => Promise<R>) => Promise<T>): Promise<T>;
}
