import { DateTime } from 'luxon';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { findSlots, validateSlot } from '../src/modules/appointments/availability.service.js';
import { FakeCalendar, MemoryStore, now } from './helpers.js';
import { calendarUnavailable } from '../src/utils/errors.js';
describe('Calendar availability', () => {
  let store:MemoryStore,calendar:FakeCalendar;
  const input={business_id:'demo-business',service_id:'pipe-repair',date:'2026-10-12',period:'morning' as const};
  async function search(args:{business_id:string;service_id:string;date:string;period:'morning'|'afternoon'|'evening'},time=now()) {
    const business=(await store.business(args.business_id))!,service=(await store.service(business.id,args.service_id))!;
    const slots=await findSlots(store,calendar,business,service,args,time);
    const iso=(v:Date)=>DateTime.fromJSDate(v,{zone:business.timezone}).toISO()!;
    return {available_slots:slots.map(s=>({start:iso(s.start),end:iso(s.end)}))};
  }
  beforeEach(()=>{store=new MemoryStore();calendar=new FakeCalendar();});
  it('returns at most three live slots with business timezone', async () => { const busy = vi.spyOn(calendar, 'busy'); const r = await search(input); expect(r.available_slots).toHaveLength(3); expect(r.available_slots[0]).toEqual({ start: '2026-10-12T09:00:00.000-04:00', end: '2026-10-12T10:00:00.000-04:00' }); expect(busy).toHaveBeenCalledOnce(); });
  it('excludes busy time and configured buffers', async () => { calendar.busyIntervals.push({ start: new Date('2026-10-12T09:00:00-04:00'), end: new Date('2026-10-12T10:00:00-04:00') }); const r = await search(input); expect(r.available_slots[0]!.start).toContain('10:15:00'); });
  it('respects service duration and closing buffers', async () => { const r = await search({ ...input, service_id: 'water-heater-assessment', period: 'afternoon' }); for (const slot of r.available_slots) expect(new Date(slot.end).getTime() - new Date(slot.start).getTime()).toBe(90 * 60000); await expect(search({ ...input, period: 'evening' })).resolves.toMatchObject({ available_slots: [] }); const b = (await store.business('demo-business'))!, s = (await store.service(b.id, 'pipe-repair'))!; expect(() => validateSlot(b, s, new Date('2026-10-12T16:00:00-04:00'), now())).toThrow(); });
  it('enforces notice, slot increments, and closed days', async () => { const b = (await store.business('demo-business'))!, s = (await store.service(b.id, 'pipe-repair'))!; expect(() => validateSlot(b, s, new Date('2026-10-12T09:00:00-04:00'), new Date('2026-10-12T08:30:00-04:00'))).toThrow(); expect(() => validateSlot(b, s, new Date('2026-10-12T09:01:00-04:00'), now())).toThrow(); expect((await search({ ...input, date: '2026-10-18' })).available_slots).toEqual([]); });
  it.each(['2026-10-10', '2026-02-30', '2026-12-01'])('rejects past, invalid, or beyond-horizon date %s', async date => { await expect(search({ ...input, date })).rejects.toMatchObject({ code: 'INVALID_REQUEST' }); });
  it('uses the changed DST offset and rejects gap/ambiguous operating times', async () => { const b = (await store.business('demo-business'))!; b.bookingHorizonDays = 200; expect((await search({ ...input, date: '2026-11-02' })).available_slots[0]!.start).toContain('-05:00'); b.operatingHours['7'] = [{ open: '02:30', close: '04:30' }]; await expect(search({ ...input, date: '2026-03-08' }, new Date('2026-03-01T12:00:00Z'))).rejects.toMatchObject({ code: 'INVALID_REQUEST' }); b.operatingHours['7'] = [{ open: '01:30', close: '04:30' }]; await expect(search({ ...input, date: '2026-11-01' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' }); });
  it('returns Calendar failures instead of simulated slots', async () => { vi.spyOn(calendar, 'busy').mockRejectedValue(calendarUnavailable()); await expect(search(input)).rejects.toMatchObject({ code: 'CALENDAR_UNAVAILABLE' }); });
});
