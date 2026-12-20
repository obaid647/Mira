import { DateTime } from 'luxon';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { findSlots, validateSlot, type SearchWindow } from '../src/modules/appointments/availability.service.js';
import { FakeCalendar, MemoryStore, now } from './helpers.js';
import { calendarUnavailable } from '../src/utils/errors.js';
describe('Calendar availability', () => {
  let store:MemoryStore,calendar:FakeCalendar;
  const input={business_id:'demo-business',service_id:'pipe-repair',date:'2026-10-12',period:'morning' as const};
  async function search(args:SearchWindow & {business_id:string;service_id:string},time=now()) {
    const business=(await store.business(args.business_id))!,service=(await store.service(business.id,args.service_id))!;
    const slots=await findSlots(store,calendar,business,service,args,time);
    const iso=(v:Date)=>DateTime.fromJSDate(v,{zone:business.timezone}).toISO()!;
    return {available_slots:slots.map(s=>({start:iso(s.start),end:iso(s.end)}))};
  }
  const starts = ({ available_slots }: Awaited<ReturnType<typeof search>>) =>
    available_slots.map(slot => slot.start.slice(11, 16));

  beforeEach(()=>{store=new MemoryStore();calendar=new FakeCalendar();});
  it('returns the earliest three slots with business timezone when there is no time preference', async () => {
    const busy = vi.spyOn(calendar, 'busy');
    const r = await search({ ...input, period: 'any' });
    expect(starts(r)).toEqual(['09:00', '09:15', '09:30']);
    expect(r.available_slots[0]).toEqual({ start: '2026-10-12T09:00:00.000-04:00', end: '2026-10-12T10:00:00.000-04:00' });
    expect(busy).toHaveBeenCalledOnce();
  });

  it('finds a specific later time on a free day and orders equally close alternatives by start', async () => {
    const busy = vi.spyOn(calendar, 'busy');
    const r = await search({ ...input, period: 'any', preferred_time: '14:00' });
    expect(starts(r)).toEqual(['14:00', '13:45', '14:15']);
    expect(busy).toHaveBeenCalledOnce();
  });

  it('offers valid grid starts near an off-grid request', async () => {
    const r = await search({ ...input, period: 'any', preferred_time: '14:07' });
    expect(starts(r)).toEqual(['14:00', '14:15', '13:45']);
  });

  it.each([
    [{ time_from: '11:00' }, ['11:00', '11:15', '11:30']],
    [{ time_to: '09:15' }, ['09:00', '09:15']],
    [{ time_from: '14:00', time_to: '14:30' }, ['14:00', '14:15', '14:30']],
    [{ time_from: '14:01', time_to: '14:29' }, ['14:15']],
    [{ time_from: '14:15', time_to: '14:15' }, ['14:15']],
  ] as const)('filters by inclusive start time bounds %j', async (bounds, expected) => {
    expect(starts(await search({ ...input, period: 'any', ...bounds }))).toEqual(expected);
  });

  it('intersects bounds with the period and ranks alternatives when the preference is outside it', async () => {
    const r = await search({ ...input, period: 'afternoon', time_from: '11:45', time_to: '12:15', preferred_time: '10:00' });
    expect(starts(r)).toEqual(['12:00', '12:15']);
    expect(r.available_slots[1]!.end).toContain('13:15:00');
  });

  it('ranks alternatives around blocked time using duration and both buffers', async () => {
    const business = (await store.business(input.business_id))!;
    business.bufferBeforeMinutes = 15;
    calendar.busyIntervals.push({ start: new Date('2026-10-12T12:00:00-04:00'), end: new Date('2026-10-12T13:00:00-04:00') });
    const r = await search({ ...input, period: 'any', preferred_time: '12:00' });
    expect(starts(r)).toEqual(['10:30', '13:30', '10:15']);
  });

  it('keeps duration and closing buffers when the requested time is too late', async () => {
    const r = await search({ ...input, service_id: 'water-heater-assessment', period: 'any', preferred_time: '16:00' });
    expect(starts(r)).toEqual(['15:15', '15:00', '14:45']);
    expect(r.available_slots[0]!.end).toContain('16:45:00');
  });

  it('keeps minimum notice when ranking alternatives', async () => {
    const r = await search({ ...input, preferred_time: '10:00' }, new Date('2026-10-12T08:30:00-04:00'));
    expect(starts(r)).toEqual(['10:30', '10:45', '11:00']);
  });

  it('ranks an exact match on the last date ahead of earlier alternatives', async () => {
    calendar.busyIntervals.push({ start: new Date('2026-10-12T13:30:00-04:00'), end: new Date('2026-10-12T14:00:00-04:00') });
    const r = await search({ ...input, date: undefined, date_from: '2026-10-12', date_to: '2026-10-13',
      period: 'any', preferred_time: '14:00' });
    expect(r.available_slots.map(slot => slot.start)).toEqual([
      '2026-10-13T14:00:00.000-04:00', '2026-10-12T14:15:00.000-04:00', '2026-10-13T13:45:00.000-04:00',
    ]);
  });

  it('applies local time bounds to each date across a daylight saving offset change', async () => {
    const busy = vi.spyOn(calendar, 'busy');
    const r = await search({ ...input, date: undefined, date_from: '2026-10-30', date_to: '2026-11-02',
      preferred_time: '10:00', time_from: '10:00', time_to: '10:00' });
    expect(r.available_slots.map(slot => slot.start)).toEqual([
      '2026-10-30T10:00:00.000-04:00', '2026-10-31T10:00:00.000-04:00', '2026-11-02T10:00:00.000-05:00',
    ]);
    expect(busy).toHaveBeenCalledOnce();
  });

  it('excludes busy time and configured buffers', async () => { calendar.busyIntervals.push({ start: new Date('2026-10-12T09:00:00-04:00'), end: new Date('2026-10-12T10:00:00-04:00') }); const r = await search(input); expect(r.available_slots[0]!.start).toContain('10:15:00'); });
  it('respects service duration and closing buffers', async () => { const r = await search({ ...input, service_id: 'water-heater-assessment', period: 'afternoon' }); for (const slot of r.available_slots) expect(new Date(slot.end).getTime() - new Date(slot.start).getTime()).toBe(90 * 60000); await expect(search({ ...input, period: 'evening' })).resolves.toMatchObject({ available_slots: [] }); const b = (await store.business('demo-business'))!, s = (await store.service(b.id, 'pipe-repair'))!; expect(() => validateSlot(b, s, new Date('2026-10-12T16:00:00-04:00'), now())).toThrow(); });
  it('enforces notice, slot increments, and closed days', async () => { const b = (await store.business('demo-business'))!, s = (await store.service(b.id, 'pipe-repair'))!; expect(() => validateSlot(b, s, new Date('2026-10-12T09:00:00-04:00'), new Date('2026-10-12T08:30:00-04:00'))).toThrow(); expect(() => validateSlot(b, s, new Date('2026-10-12T09:01:00-04:00'), now())).toThrow(); expect((await search({ ...input, date: '2026-10-18' })).available_slots).toEqual([]); });
  it.each(['2026-10-10', '2026-02-30', '2026-12-01'])('rejects past, invalid, or beyond-horizon date %s', async date => { await expect(search({ ...input, date })).rejects.toMatchObject({ code: 'INVALID_REQUEST' }); });
  it('uses the changed DST offset and rejects gap/ambiguous operating times', async () => { const b = (await store.business('demo-business'))!; b.bookingHorizonDays = 200; expect((await search({ ...input, date: '2026-11-02' })).available_slots[0]!.start).toContain('-05:00'); b.operatingHours['7'] = [{ open: '02:30', close: '04:30' }]; await expect(search({ ...input, date: '2026-03-08' }, new Date('2026-03-01T12:00:00Z'))).rejects.toMatchObject({ code: 'INVALID_REQUEST' }); b.operatingHours['7'] = [{ open: '01:30', close: '04:30' }]; await expect(search({ ...input, date: '2026-11-01' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' }); });
  it('returns Calendar failures instead of simulated slots', async () => { vi.spyOn(calendar, 'busy').mockRejectedValue(calendarUnavailable()); await expect(search(input)).rejects.toMatchObject({ code: 'CALENDAR_UNAVAILABLE' }); });
});
