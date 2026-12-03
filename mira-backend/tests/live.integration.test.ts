import { afterAll, describe, expect, it } from 'vitest';
import { parseEnv } from '../src/config/env.js';
import { createDatabase } from '../src/config/database.js';
import { createStore } from '../src/config/store.js';
import { DatabaseCalendarCredentials } from '../src/integrations/google-calendar/credentials.js';
import { GoogleCalendar } from '../src/integrations/google-calendar/calendar.service.js';
import { AppointmentService } from '../src/modules/appointments/appointment.service.js';
import { PostgresBookingLock } from '../src/modules/appointments/booking-lock.js';
import { booking } from './helpers.js';

describe.skipIf(process.env.LIVE_TEST_ENABLED !== 'true')('Two explicitly configured live test businesses', () => {
  let db: ReturnType<typeof createDatabase> | undefined;
  afterAll(async () => { await db?.close(); });
  async function setup() {
    const ids = (process.env.LIVE_BUSINESS_IDS ?? '').split(',').map(id => id.trim()).filter(Boolean);
    if (ids.length !== 2 || ids[0] === ids[1]) throw new Error('Set LIVE_BUSINESS_IDS to two distinct test business IDs.');
    const env = parseEnv(process.env); db ??= createDatabase(env);
    const store = createStore(db.prisma), businesses = await Promise.all(ids.map(id => store.business(id)));
    for (const b of businesses) { expect(b?.isSampleData).toBe(true); expect(b?.calendarId).toBeTruthy(); expect(b?.googleSubject).toBeTruthy(); }
    expect(businesses[0]!.calendarId).not.toBe(businesses[1]!.calendarId); expect(businesses[0]!.googleSubject).not.toBe(businesses[1]!.googleSubject);
    return { env, store, businesses: businesses.map(b => b!), calendar: new GoogleCalendar(new DatabaseCalendarCredentials(env, db.prisma), env.CALENDAR_TIMEOUT_MS) };
  }
  it('retrieves busy intervals independently through encrypted account credentials', async () => {
    const { businesses, calendar } = await setup(), start = new Date();
    for (const b of businesses) expect(Array.isArray(await calendar.busy(b, { start, end: new Date(start.getTime() + 86400000) }))).toBe(true);
  }, 30000);
  it.skipIf(process.env.LIVE_BOOKING_ENABLED !== 'true')('persists one real event per tenant and independently deduplicates a shared request ID', async () => {
    const { env, store, businesses, calendar } = await setup();
    const starts = [process.env.LIVE_TEST_START_A, process.env.LIVE_TEST_START_B];
    const services = [process.env.LIVE_SERVICE_ID_A, process.env.LIVE_SERVICE_ID_B];
    if (starts.some(v => !v) || services.some(v => !v)) throw new Error('Set LIVE_TEST_START_A/B and LIVE_SERVICE_ID_A/B to valid future test slots and services.');
    const service = new AppointmentService(store, calendar, new PostgresBookingLock(db!.lockPool, env.BOOKING_LOCK_WAIT_MS), () => new Date());
    const requestId = 'live-test:' + starts.join(':');
    const inputs = businesses.map((b, i) => booking({ business_id: b.id, service_id: services[i]!, appointment_start: starts[i]!, booking_request_id: requestId }));
    const results = await Promise.all(inputs.map(input => service.create(input)));
    expect(results[0]!.appointment_id).not.toBe(results[1]!.appointment_id);
    for (const [i, b] of businesses.entries()) {
      const appointment = await store.appointment(requestId, b.id); expect(appointment?.businessId).toBe(b.id);
      expect((await calendar.get(b, appointment!.googleCalendarEventId))?.businessId).toBe(b.id);
      expect((await service.create(inputs[i]!)).appointment_id).toBe(results[i]!.appointment_id);
    }
  }, 60000);
});
