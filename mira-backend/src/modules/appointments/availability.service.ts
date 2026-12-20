import { DateTime } from 'luxon';
import type { Business, Interval, Service, Store } from '../../types/domain.js';
import type { Calendar } from '../../integrations/google-calendar/calendar.types.js';
import { calendarUnavailable, invalid, slotUnavailable } from '../../utils/errors.js';
export const overlaps = (a: Interval, b: Interval) => a.start < b.end && b.start < a.end;
export function reserved(b: Business, slot: Interval): Interval {
  return { start: new Date(slot.start.getTime() - b.bufferBeforeMinutes * 60000), end: new Date(slot.end.getTime() + b.bufferAfterMinutes * 60000) };
}
export function localDay(b: Business, date: string, now: Date) {
  const day = DateTime.fromISO(date, { zone: b.timezone });
  const today = DateTime.fromJSDate(now, { zone: b.timezone }).startOf('day');
  if (!day.isValid || day.toISODate() !== date || day < today || day > today.plus({ days: b.bookingHorizonDays })) throw invalid('Please choose a valid date within the booking window.');
  return day;
}
export function openingWindows(b: Business, date: string, now: Date): Interval[] {
  const day = localDay(b, date, now);
  return (b.operatingHours[String(day.weekday)] ?? []).map(hours => {
    const parse = (time: string) => {
      const [hour, minute] = time.split(':').map(Number);
      const dt = day.set({ hour: hour!, minute: minute! });
      // Reject DST gaps and ambiguous wall times instead of silently shifting them.
      if (dt.toFormat('HH:mm') !== time || dt.getPossibleOffsets().length !== 1) throw invalid('That operating time is ambiguous. Please choose another date.');
      return dt.toJSDate();
    };
    return { start: parse(hours.open), end: parse(hours.close) };
  });
}
export function validateSlot(b: Business, s: Service, start: Date, now: Date): Interval {
  if (!Number.isFinite(start.getTime())) throw invalid('Please provide a valid appointment time.');
  if (s.durationMinutes === null) throw slotUnavailable();
  const local = DateTime.fromJSDate(start, { zone: b.timezone });
  const windows = openingWindows(b, local.toISODate()!, now);
  const slot = { start, end: new Date(start.getTime() + s.durationMinutes * 60000) };
  const padded = reserved(b, slot);
  const aligned = local.second === 0 && local.millisecond === 0 && windows.some(w => (start.getTime() - w.start.getTime()) % (b.slotIntervalMinutes * 60000) === 0);
  if (!aligned || start.getTime() < now.getTime() + b.minimumNoticeMinutes * 60000 || !windows.some(w => padded.start >= w.start && padded.end <= w.end)) throw slotUnavailable();
  return slot;
}
export async function occupied(store: Store, calendar: Calendar, b: Business, range: Interval, exclude?: string, original?:{googleCalendarEventId:string;startTime:Date;endTime:Date}): Promise<Interval[]> {
  if (!b.calendarId) throw calendarUnavailable();
  const extra = (b.bufferBeforeMinutes + b.bufferAfterMinutes) * 60000;
  const queryRange = { start: new Date(range.start.getTime() - extra), end: new Date(range.end.getTime() + extra) };
  const [busy, reservations] = await Promise.all([calendar.busy(b,queryRange),store.reservations(b.id,b.calendarId,queryRange,exclude)]);
  let external=busy;
  if (original && overlaps(queryRange,{start:original.startTime,end:original.endTime})) {
    // FreeBusy can merge overlapping events. Only replace the portion covered by the verified original
    // with individually identified busy events, preserving every interval outside it.
    const window={start:new Date(Math.max(+original.startTime,+queryRange.start)),end:new Date(Math.min(+original.endTime,+queryRange.end))};
    const others=await calendar.busyExcept?.(b,window,original.googleCalendarEventId);
    if (!others) throw calendarUnavailable();
    external=busy.flatMap(v=>!overlaps(v,window)?[v]:[
      ...(v.start<window.start?[{start:v.start,end:window.start}]:[]),
      ...(v.end>window.end?[{start:window.end,end:v.end}]:[]),
    ]).concat(others);
  }
  return [...external.map(v => reserved(b, v)), ...reservations];
}
export interface SearchWindow {
  date?: string; date_from?: string; date_to?: string; period: 'morning'|'afternoon'|'evening'|'any';
  preferred_time?: string; time_from?: string; time_to?: string;
}

const periodBounds = {
  any: [0, 24 * 60 - 1],
  morning: [0, 12 * 60 - 1],
  afternoon: [12 * 60, 17 * 60 - 1],
  evening: [17 * 60, 24 * 60 - 1],
} as const;

function minuteOfDay(time: string) {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}

export function startMinuteBounds(input: Pick<SearchWindow, 'period' | 'time_from' | 'time_to'>) {
  const [first, last] = periodBounds[input.period];
  return {
    first: input.time_from === undefined ? first : Math.max(first, minuteOfDay(input.time_from)),
    last: input.time_to === undefined ? last : Math.min(last, minuteOfDay(input.time_to)),
  };
}

type AvailableSlot = Interval & { matchesPreferredTime?: boolean };

export async function findSlots(store:Store,calendar:Calendar,b:Business,service:Service,input:SearchWindow,now:Date,
  replacing?:{bookingRequestId:string;googleCalendarEventId:string;startTime:Date;endTime:Date}):Promise<AvailableSlot[]> {
  if ((input.date && (input.date_from || input.date_to)) || !!input.date_from !== !!input.date_to) throw invalid('Choose a date or an inclusive range.');
  const today=DateTime.fromJSDate(now,{zone:b.timezone}).startOf('day');
  const from=localDay(b,input.date??input.date_from??today.toISODate()!,now);
  const last=localDay(b,input.date??input.date_to??today.plus({days:b.bookingHorizonDays}).toISODate()!,now);
  if (last<from) throw invalid('The end date precedes the start date.');
  const busy=await occupied(store,calendar,b,{start:from.toJSDate(),end:last.plus({days:1}).toJSDate()},replacing?.bookingRequestId,replacing);
  const step=b.slotIntervalMinutes*60000, duration=(service.durationMinutes??0)*60000;
  if (!duration) return [];

  const bounds = startMinuteBounds(input);
  const preferred = input.preferred_time === undefined ? undefined : minuteOfDay(input.preferred_time);
  const ranked: { slot: AvailableSlot; distance: number }[] = [];
  const results = () => ranked.map(({ slot }) => slot);
  const before=b.bufferBeforeMinutes*60000, after=b.bufferAfterMinutes*60000;
  const earliest=now.getTime()+b.minimumNoticeMinutes*60000;
  busy.sort((a,b)=>a.start.getTime()-b.start.getTime());
  let nextBusy=0;
  for(let day=from;day<=last;day=day.plus({days:1})) {
    const windows=openingWindows(b,day.toISODate()!,now).sort((a,b)=>+a.start-+b.start);
    for(const w of windows) {
      const grid=(value:number)=>+w.start+Math.ceil((value-w.start.getTime())/step)*step;
      let ms=grid(Math.max(earliest,+w.start+before));
      while(ms+duration+after<=+w.end) {
        while(nextBusy<busy.length && +busy[nextBusy]!.end<=ms-before) nextBusy++;
        const conflict=busy[nextBusy];
        if (conflict && +conflict.start<ms+duration+after) {
          ms=grid(+conflict.end+before);
          continue;
        }
        const start = ms;
        ms += step;
        if (start === replacing?.startTime.getTime()) continue;
        const local = DateTime.fromMillis(start, { zone: b.timezone });
        const minute = local.hour * 60 + local.minute;
        if (minute < bounds.first || minute > bounds.last) continue;

        const distance = preferred === undefined ? 0 : Math.abs(minute - preferred);
        // The scan is chronological, so a later slot cannot win a tie with a retained slot.
        if (distance >= (ranked[2]?.distance ?? Infinity) || local.getPossibleOffsets().length !== 1) continue;
        ranked.push({ distance, slot: {
          start: new Date(start), end: new Date(start + duration),
          matchesPreferredTime: preferred === undefined ? undefined : distance === 0,
        } });
        ranked.sort((a, b) => a.distance - b.distance || +a.slot.start - +b.slot.start);
        if (ranked.length > 3) ranked.pop();
        if (ranked[2]?.distance === 0) return results();
      }
    }
  }
  return results();
}
