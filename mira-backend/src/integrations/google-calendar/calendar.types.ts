import type { Attempt, Business, Interval, Service } from '../../types/domain.js';
export interface CalendarEvent {
  etag?: string; operationId?: string; id: string; start: Date; end: Date; status: string;
  location?: string; bookingRequestId: string; fingerprint: string; businessId: string;
}
export interface Calendar {
  busyExcept?(business: Business, range: Interval, eventId: string): Promise<Interval[]>;
  move?(business: Business, event: CalendarEvent, range: Interval, operationId: string): Promise<CalendarEvent>;
  cancel?(business: Business, event: CalendarEvent): Promise<void>;
  absenceVerified?(business: Business, eventId: string): Promise<boolean>;
  busy(business: Business, range: Interval): Promise<Interval[]>;
  insert(business: Business, service: Service, attempt: Attempt): Promise<CalendarEvent>;
  get(business: Business, eventId: string): Promise<CalendarEvent | null>;
}
