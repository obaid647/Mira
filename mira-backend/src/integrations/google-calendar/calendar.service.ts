import { DateTime } from 'luxon';
import { calendar, calendar_v3 } from 'googleapis/build/src/apis/calendar/index.js';
import { OAuth2Client } from 'google-auth-library';
import type { Attempt, Business, Interval, Service } from '../../types/domain.js';
import type { Calendar, CalendarEvent } from './calendar.types.js';
import type { CalendarCredentialResolver } from './credentials.js';
import { calendarUnavailable } from '../../utils/errors.js';
import { withDeadline } from '../../utils/deadline.js';
import { CalendarWriteError } from './calendar.errors.js';
function status(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  if ('response' in error && typeof error.response === 'object' && error.response !== null && 'status' in error.response) return Number(error.response.status);
  return 'code' in error && typeof error.code === 'number' ? error.code : undefined;
}
function decodeEvent(e: calendar_v3.Schema$Event): CalendarEvent {
  const start = new Date(e.start?.dateTime ?? ''), end = new Date(e.end?.dateTime ?? '');
  const meta = e.extendedProperties?.private;
  if (!e.id || !Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end <= start) throw calendarUnavailable();
  return { etag: e.etag ?? undefined, operationId: meta?.operationId, id: e.id, start, end, status: e.status ?? 'unknown', location: e.location ?? undefined, bookingRequestId: meta?.bookingRequestId ?? '', fingerprint: meta?.fingerprint ?? '', businessId: meta?.businessId ?? '' };
}
export class GoogleCalendar implements Calendar {
  constructor(private credentials: CalendarCredentialResolver, private timeoutMs: number) {}
  private async client(b: Business) {
    if (!b.calendarId) throw calendarUnavailable();
    const credentials = await this.credentials.resolve(b.id);
    if (credentials.calendarId !== undefined && (credentials.calendarId !== b.calendarId || credentials.googleSubject !== b.googleSubject)) throw calendarUnavailable();
    const auth = new OAuth2Client(credentials.clientId, credentials.clientSecret);
    auth.setCredentials({ refresh_token: credentials.refreshToken });
    auth.transporter.defaults = { ...auth.transporter.defaults, timeout: this.timeoutMs, retry: false };
    const api = calendar({ version: 'v3', auth });
    const failed = async (error: unknown) => {
      const body = (error as { response?: { data?: { error?: unknown } } })?.response?.data;
      if (status(error) === 401 || body?.error === 'invalid_grant') await credentials.onAuthError?.();
    };
    return { api, failed };
  }
  async busy(b: Business, range: Interval): Promise<Interval[]> {
    try {
      const { api, failed } = await this.client(b);
      const response = await withDeadline(api.freebusy.query({ requestBody: { timeMin: range.start.toISOString(), timeMax: range.end.toISOString(),
        timeZone: b.timezone, items: [{ id: b.calendarId! }] } }, { timeout: this.timeoutMs, retry: false }).catch(async error => { await failed(error); throw error; }), this.timeoutMs, calendarUnavailable);
      const calendar = response.data.calendars?.[b.calendarId!];
      if (!calendar || calendar.errors?.length || !Array.isArray(calendar.busy)) throw calendarUnavailable();
      return calendar.busy.map(item => {
        const start = new Date(item.start ?? ''), end = new Date(item.end ?? '');
        if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end <= start) throw calendarUnavailable();
        return { start, end };
      });
    } catch { throw calendarUnavailable(); }
  }
  async get(b: Business, eventId: string): Promise<CalendarEvent | null> {
    try {
      const { api, failed } = await this.client(b);
      const response = await withDeadline(api.events.get({ calendarId: b.calendarId!, eventId }, { timeout: this.timeoutMs, retry: false }).catch(async error => { await failed(error); throw error; }), this.timeoutMs, calendarUnavailable);
      if (response.data.status === 'cancelled') return null;
      return decodeEvent(response.data);
    } catch (error) { if (status(error) === 404 || status(error) === 410) return null; throw calendarUnavailable(); }
  }
  async absenceVerified(b: Business, eventId: string) {
    const { api, failed } = await this.client(b);
    try {
      const selected = await api.calendarList.get({ calendarId:b.calendarId! },{ timeout:this.timeoutMs,retry:false });
      if (selected.data.id !== b.calendarId || !['writer','owner'].includes(selected.data.accessRole??'')) return false;
      return (await this.get(b,eventId)) === null;
    } catch (error) { await failed(error); throw calendarUnavailable(); }
  }
  async busyExcept(b: Business, range: Interval, eventId: string): Promise<Interval[]> {
    const { api, failed } = await this.client(b);
    try {
      const intervals: Interval[] = [];
      const deadline = Date.now() + this.timeoutMs;
      let pageToken: string | undefined;
      for (let page=0; page<8; page++) {
        const remaining=deadline-Date.now();
        if (remaining<=0) throw calendarUnavailable();
        const result: {data:calendar_v3.Schema$Events} = await api.events.list({calendarId:b.calendarId!,singleEvents:true,
          timeMin:range.start.toISOString(),timeMax:range.end.toISOString(),maxResults:250,pageToken},
          {timeout:remaining,retry:false});
        if (!['owner','writer'].includes(result.data.accessRole ?? '') || !result.data.items) throw calendarUnavailable();
        for (const e of result.data.items) {
          if (e.id === eventId || e.status === 'cancelled' || e.transparency === 'transparent') continue;
          const instant = (value?: calendar_v3.Schema$EventDateTime) => value?.dateTime ? new Date(value.dateTime)
            : DateTime.fromISO(value?.date ?? '',{zone:result.data.timeZone ?? b.timezone}).startOf('day').toJSDate();
          const start = instant(e.start), end = instant(e.end);
          if (!e.id || !Number.isFinite(+start) || !Number.isFinite(+end) || end<=start) throw calendarUnavailable();
          intervals.push({start,end});
        }
        pageToken=result.data.nextPageToken ?? undefined;
        if (!pageToken) return intervals;
      }
      throw calendarUnavailable();
    } catch(error) { await failed(error); throw calendarUnavailable(); }
  }
  async move(b: Business, event: CalendarEvent, range: Interval, operationId: string) {
    if (!event.etag || event.businessId !== b.id) throw calendarUnavailable();
    const { api, failed } = await this.client(b);
    try {
      const response = await api.events.patch({calendarId:b.calendarId!,eventId:event.id,sendUpdates:'none',requestBody:{
        start:{dateTime:range.start.toISOString()},end:{dateTime:range.end.toISOString()},
        extendedProperties:{private:{businessId:b.id,bookingRequestId:event.bookingRequestId,fingerprint:event.fingerprint,operationId}},
      }},{headers:{'If-Match':event.etag},timeout:this.timeoutMs,retry:false});
      return decodeEvent(response.data);
    } catch(error) {await failed(error); throw error;}
  }
  async cancel(b: Business, event: CalendarEvent) {
    if (!event.etag || event.businessId !== b.id) throw calendarUnavailable();
    const { api, failed } = await this.client(b);
    try { await api.events.delete({calendarId:b.calendarId!,eventId:event.id,sendUpdates:'none'},
      {headers:{'If-Match':event.etag},timeout:this.timeoutMs,retry:false}); }
    catch(error) { await failed(error); throw error; }
  }
  async insert(b: Business, service: Service, a: Attempt): Promise<CalendarEvent> {
    let api: calendar_v3.Calendar;
    let failed: (error: unknown) => Promise<void>;
    try { ({ api, failed } = await this.client(b)); } catch { throw new CalendarWriteError(true); }
    if (a.businessId !== b.id || a.calendarId !== b.calendarId || a.googleSubject !== b.googleSubject) throw new CalendarWriteError(true);
    try {
      const response = await withDeadline(api.events.insert({ calendarId: a.calendarId, sendUpdates: 'none', requestBody: {
        id: a.eventId, summary: `${b.isSampleData ? '[SAMPLE DATA] ' : ''}${b.name}: ${service.name}`,
        location: (a.snapshot.calendar_location ?? a.snapshot.service_address) || undefined,
        description: `Customer: ${a.snapshot.customer_name}\nPhone: ${a.snapshot.customer_phone}\nProblem: ${a.snapshot.problem_description}`,
        start: { dateTime: a.startTime.toISOString(), timeZone: b.timezone }, end: { dateTime: a.endTime.toISOString(), timeZone: b.timezone },
        transparency: 'opaque', extendedProperties: { private: { bookingRequestId: a.bookingRequestId, fingerprint: a.fingerprint, businessId: a.businessId } },
      } }, { timeout: this.timeoutMs, retry: false }), this.timeoutMs, () => new CalendarWriteError(false));
      return decodeEvent(response.data);
    } catch (error) {
      await failed(error);
      if (status(error) === 409) {
        try { const existing = await this.get(b, a.eventId); if (existing) return existing; } catch { /* retain uncertain reservation */ }
        throw new CalendarWriteError(false);
      }
      if (error instanceof CalendarWriteError) throw error;
      throw new CalendarWriteError([400, 401, 403, 404, 410, 422].includes(status(error) ?? 0));
    }
  }
}
