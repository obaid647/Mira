import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { createDatabase } from '../src/config/database.js';
import { createStore } from '../src/config/store.js';
import { createApp } from '../src/app.js';
import { secretHash } from '../src/middleware/auth.js';
import { PostgresBookingLock } from '../src/modules/appointments/booking-lock.js';
import { ConfigurationService } from '../src/modules/configuration/configuration.service.js';
import pino from 'pino';
import { NotificationRepository } from '../src/modules/notifications/notification.repository.js';
import { FakeCalendar, now, signedTool, testEnv } from './helpers.js';
import { fixtureRows, makeWorkbook } from './fixtures/configuration.js';
import type { CallContext } from '../src/types/domain.js';

type Db = ReturnType<typeof createDatabase>;
type Turns = NonNullable<CallContext['turns']>;
const phone = '+15195550123', otherPhone = '+15195550124';
const affirmative = (question: string): Turns => [{ role: 'agent', content: question }, { role: 'user', content: 'Yes' }];

export function appointmentWorkflowTests(databases: () => [Db, Db], tenant: (id: string) => Promise<unknown>) {
  async function fixture(industry: 'painting' | 'bicycle' = 'bicycle', options: { private?: boolean, changes?: boolean, extraType?: boolean, estimate?: boolean } = {}) {
    const [db, peer] = databases();
    const id: string = randomUUID();
    await tenant(id);
    const calendar = new FakeCalendar(), clock = { time: now() };
    const logs: string[] = [];
    const logger = pino({ level: 'info' }, { write: line => { logs.push(line); } });
    const sender = { sendSms: vi.fn(async (_input: { to: string, body: string }) => ({ sid: 'synthetic' })) };
    const capture = { code: '', readCode: vi.fn(async () => capture.code) };
    const env = {
      ...testEnv(),
      SMS_ENABLED: true,
      AREA_TOKEN_SECRET: 'test-area-secret-at-least-thirty-two-chars',
      APPOINTMENT_OTP_SECRET: 'test-otp-secret-at-least-thirty-two-chars'
    };
    const store = createStore(db.prisma);
    const launch = (connection: Db, privateCapture = options.private) => createApp({
      db: connection.prisma,
      store: connection === db ? store : createStore(connection.prisma),
      env,
      calendar,
      lock: new PostgresBookingLock(connection.lockPool, 5000),
      logger,
      now: () => clock.time,
      notifications: { enabled: true, wake: () => { } },
      verificationSms: sender,
      privateCapture: privateCapture ? capture : undefined
    });
    const app = launch(db), otherApp = launch(peer);
    const send = (tool: string, args: object = {}, turns: Turns | undefined = [], call = id, server = app) =>
      signedTool(server, tool, args, { key: id, call: { agent_id: 'agent-' + id, call_id: call, transcript_object: turns } });
    await db.prisma.businessApiKey.create({ data: { businessId: id, kind: 'tools', label: 'test', secretHash: secretHash(id) } });
    await db.prisma.googleCalendarConnection.update({ where: { businessId: id }, data: { status: 'CONNECTED', googleSubject: id, selectedCalendarId: 'calendar-' + id } });
    const config = new ConfigurationService(db.prisma, new PostgresBookingLock(db.lockPool, 5000), 'sandbox');
    const publish = async (label: string, previous: string | null = null) => {
      const rows = fixtureRows(industry, label);
      rows['Business Info'] = rows['Business Info']!.filter(([key]) => key !== 'knowledge_version');
      const types = rows.Appointments!;
      types[0]!.push('cancel_allowed', 'reschedule_allowed', 'estimate_required');
      types[1]!.push(String(options.changes ?? true), String(options.changes ?? true), String(options.estimate ?? false));
      if (industry === 'bicycle') types[1]![3] = 'at_business';
      if (options.extraType) {
        const remote = [...types[1]!];
        remote[0] = 'REMOTE';
        remote[1] = 'Phone consultation';
        remote[3] = 'remote';
        remote[4] = '15';
        types.push(remote);
        rows.Services![1]![6] = 'VISIT;REMOTE';
      }
      const batch = await config.stage(id, 'operator', makeWorkbook(rows));
      expect(batch.diagnostics).toEqual([]);
      await config.approve(id, batch.version!.id, 'operator', 'Fixture reviewer', 'synthetic', batch.sources.map(s => s.sha256));
      await config.activate(id, batch.version!.id, previous, 'operator', 'PUBLISH');
      return batch.version!.id;
    };
    const version = await publish('v1');
    await send('get_business_information').expect(200);
    const match = await send('get_services', { service_query: industry === 'bicycle' ? 'bike tune-up' : 'walls' }).expect(200);
    const serviceIds = match.body.matches.map((s: { service_id: string }) => s.service_id);
    const search = (args: object = {}, call = id) => send('check_availability', {
      service_ids: serviceIds,
      appointment_type_id: 'VISIT',
      ...(industry === 'painting' ? { service_address: '1 Example St' } : {}),
      ...args
    }, [], call);
    const prepare = (slot: string, args: object = {}, call = id) => send('prepare_action', {
      action: 'CREATE_APPOINTMENT',
      request_id: randomUUID(),
      customer_name: 'Fixture caller',
      customer_phone: phone,
      slot_id: slot,
      ...args
    }, [], call);
    const execute = (tool: string, p: { action_token: string, question: string }, call = id, server = app) => send(tool, { action_token: p.action_token }, affirmative(p.question), call, server);
    const book = async (index = 0, customerPhone = phone) => {
      const slots = (await search().expect(200)).body.available_slots;
      const p = (await prepare(slots[index].slot_id, { customer_phone: customerPhone }).expect(200)).body;
      const result = (await execute('create_appointment', p).expect(200)).body;
      expect(result.status).toBe('confirmed');
      return result;
    };
    const start = (number = phone, call = id) => send('start_appointment_verification', { phone: number }, affirmative('May I send a verification text to the number ending in ' + number.slice(-4) + '?'), call);
    const verify = async (call = id, number = phone) => {
      const challenge = (await start(number, call).expect(200)).body.challenge_id;
      capture.code = sender.sendSms.mock.calls.at(-1)![0].body.match(/\b\d{6}\b/)![0];
      const r = await send('verify_appointment_customer', { challenge_id: challenge }, [], call).expect(200);
      expect(r.body.status).toBe('verified');
      return r.body.authorization as string;
    };
    return {
      db,
      store,
      logs,
      id,
      app,
      otherApp,
      launch,
      clock,
      calendar,
      sender,
      capture,
      send,
      search,
      prepare,
      execute,
      book,
      verify,
      start,
      publish,
      version,
      serviceIds
    };
  }
  it('books two industries through the signed contract and denies cross-tenant slots, actions, customers and calendars', async () => {
    const a = await fixture('painting', { private: true }), b = await fixture('bicycle', { private: true });
    const optionsA = (await a.search().expect(200)).body, optionsB = (await b.search().expect(200)).body;
    for (const [v, duration] of [[optionsA, 45], [optionsB, 30]] as const) {
      expect(v.available_slots).toHaveLength(3);
      const first = v.available_slots[0];
      expect(Date.parse(first.end) - Date.parse(first.start)).toBe(duration * 60000);
    }
    expect(optionsA.timezone).not.toBe(optionsB.timezone);
    const slotA = optionsA.available_slots[0].slot_id;
    expect((await b.prepare(slotA)).body.status).toBe('stale_slot');
    const p = (await a.prepare(slotA, { request_id: 'same' })).body, q = (await b.prepare(optionsB.available_slots[0].slot_id, { request_id: 'same' })).body;
    expect((await b.execute('create_appointment', p)).body.status).toBe('stale_action');
    expect((await a.execute('cancel_appointment', p)).body.status).toBe('stale_action');
    const x = (await a.execute('create_appointment', p)).body, y = (await b.execute('create_appointment', q)).body;
    expect(x.status).toBe('confirmed');
    expect(y.status).toBe('confirmed');
    const authA = await a.verify(), authB = await b.verify();
    expect((await b.send('lookup_appointment', { authorization: authA })).body.status).toBe('verification_required');
    expect((await b.send('lookup_appointment', { authorization: authB })).body.appointments.map((v: { appointment_id: string }) => v.appointment_id)).toEqual([y.appointment_id]);
    expect((await b.send('prepare_action', { action: 'CANCEL_APPOINTMENT', appointment_id: x.appointment_id, authorization: authB, request_id: 'foreign' })).body.status).toBe('verification_required');
    expect(a.calendar.events.size).toBe(1);
    expect(b.calendar.events.size).toBe(1);
    expect([...a.calendar.events.values()][0]?.location).toBe('1 Example St');
    const shopAddress = [...b.calendar.events.values()][0]?.location;
    expect(shopAddress).toBeTruthy();
    expect(q.question).toContain(shopAddress);
  });
  it('searches dates, ranges, multiple types and preferences with bounded provider queries and scoped expiry', async () => {
    const h = await fixture('bicycle', { extraType: true }), busy = vi.spyOn(h.calendar, 'busy');
    expect((await h.send('check_availability', { service_ids: h.serviceIds })).body.appointment_types).toHaveLength(2);
    const r = await h.search({ appointment_type_id: 'REMOTE', date_from: '2026-10-12', date_to: '2026-10-19', period: 'afternoon' });
    expect(r.body.available_slots).toHaveLength(3);
    expect(busy).toHaveBeenCalledTimes(1);
    const slot = r.body.available_slots[0];
    expect(slot.start).toContain('T12:');
    expect(Date.parse(slot.end) - Date.parse(slot.start)).toBe(900000);
    expect((await h.search({ date: '2026-10-18' })).body.status).toBe('no_availability');
    const eastern = await fixture('painting');
    expect((await eastern.search({ date: '2026-10-12' })).body.available_slots[0].start).toContain('-04:00');
    expect((await eastern.search({ date: '2026-11-02' })).body.available_slots[0].start).toContain('-05:00');
    await h.search({ date_to: '2026-10-19' }).expect(400);
    expect((await h.search({ appointment_type_id: 'missing' })).body.status).toBe('policy_restriction');
    await h.search({ date: '2028-01-01' }).expect(400);
    await h.send('get_business_information', {}, [], 'other-call');
    expect((await h.prepare(slot.slot_id, {}, 'other-call')).body.status).toBe('stale_slot');
    h.clock.time = new Date(+h.clock.time + 300001);
    expect((await h.prepare(slot.slot_id)).body.status).toBe('stale_slot');
    const fresh = (await h.search()).body.available_slots[0];
    await h.publish('v2', h.version);
    await h.send('get_business_information');
    expect((await h.prepare(fresh.slot_id)).body.status).toBe('stale_slot');
    await h.db.prisma.googleCalendarConnection.update({ where: { businessId: h.id }, data: { status: 'DISCONNECTED' } });
    expect((await h.search()).body.status).toBe('provider_unavailable');
  });
  it('binds exact confirmation to one preparation, caller turn, call, expiry and unmodified payload', async () => {
    const h = await fixture(), slot = (await h.search()).body.available_slots[0].slot_id;
    const p = (await h.prepare(slot)).body;
    expect((await h.send('create_appointment', { action_token: p.action_token })).body.status).toBe('confirmation_required');
    await h.send('create_appointment', { action_token: p.action_token, confirmed: true }).expect(400);
    await h.send('create_appointment', { action_token: p.action_token, appointment_start: '2026-10-12T11:00:00Z' }).expect(400);
    const corrected = (await h.prepare(slot, { customer_name: 'Corrected Name' })).body;
    expect((await h.execute('create_appointment', p)).body.status).toBe('withdrawn');
    expect((await h.send('create_appointment', { action_token: corrected.action_token }, affirmative(p.question))).body.status).toBe('withdrawn');
    const q = (await h.prepare(slot)).body;
    expect((await h.send('prepare_action', { action: 'WITHDRAW', request_id: 'withdraw', action_token: q.action_token })).body.status).toBe('withdrawn');
    const stale = (await h.prepare(slot)).body;
    h.clock.time = new Date(+h.clock.time + 300001);
    expect((await h.execute('create_appointment', stale)).body.status).toBe('action_expired');
    expect(h.calendar.inserts).toBe(0);
  });
  it('serializes competing calls, recovers lost create responses after restart, and preserves post-call SMS', async () => {
    const h = await fixture(), other = 'another-call';
    await h.send('get_business_information', {}, [], other);
    const a = (await h.prepare((await h.search()).body.available_slots[0].slot_id, { sms_consent: true })).body;
    const b = (await h.prepare((await h.search({}, other)).body.available_slots[0].slot_id, {}, other)).body;
    const insert = h.calendar.insert.bind(h.calendar);
    vi.spyOn(h.calendar, 'insert').mockImplementationOnce(async (...args) => {
      await insert(...args);
      throw Error('lost response');
    });
    const first = await h.execute('create_appointment', a);
    expect(first.body.status).toBe('uncertain_outcome');
    const [x, y] = await Promise.all([h.send('get_action_status', { action_token: a.action_token }, [], h.id, h.otherApp), h.execute('create_appointment', a)]);
    expect(x.body.status).toBe('confirmed');
    expect(y.body).toEqual(x.body);
    expect((await h.execute('create_appointment', b, other)).body.status).toBe('booking_conflict');
    expect(h.calendar.inserts).toBe(1);
    expect(await h.db.prisma.smsNotification.count({ where: { businessId: h.id, state: 'PENDING', eventKey: 'booking-confirmation' } })).toBe(1);
    expect(await h.db.prisma.appointmentChange.count({ where: { businessId: h.id } })).toBe(1);
  });
  it('requires private verification capture and consent, limits challenges and binds single-use authorizations', async () => {
    const h = await fixture('bicycle', { private: true });
    await h.book();
    const foreign = 'different-call';
    await h.send('get_business_information', {}, [], foreign);
    expect((await h.send('start_appointment_verification', { phone })).body.status).toBe('missing_information');
    const publicApp = h.launch(h.db, false);
    expect((await h.send('start_appointment_verification', { phone }, [], h.id, publicApp)).body.status).toBe('staff_review_required');
    expect(h.sender.sendSms).not.toHaveBeenCalled();
    const unknown = (await h.start(otherPhone)).body;
    expect(unknown.status).toBe('verification_started');
    expect(h.sender.sendSms).not.toHaveBeenCalled();
    h.clock.time = new Date(+h.clock.time + 61000);
    const c = (await h.start()).body;
    expect(c.status).toBe(unknown.status);
    expect((await h.start()).body.status).toBe(unknown.status);
    expect(h.sender.sendSms).toHaveBeenCalledTimes(1);
    const code = h.sender.sendSms.mock.calls[0]![0].body.match(/\b\d{6}\b/)![0];
    const saved = await h.db.prisma.appointmentVerification.findUniqueOrThrow({ where: { id: c.challenge_id } });
    expect(saved.codeDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(saved)).not.toContain('"' + code + '"');
    h.capture.code = code;
    expect((await h.send('verify_appointment_customer', { challenge_id: c.challenge_id }, [], foreign)).body.status).toBe('invalid_verification');
    h.capture.code = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) expect((await h.send('verify_appointment_customer', { challenge_id: c.challenge_id })).body.status).toBe('invalid_verification');
    h.capture.code = code;
    expect((await h.send('verify_appointment_customer', { challenge_id: c.challenge_id })).body.status).toBe('invalid_verification');
    h.clock.time = new Date(+h.clock.time + 61000);
    const replaced = (await h.start()).body;
    h.clock.time = new Date(+h.clock.time + 61000);
    const pending = (await h.start()).body;
    expect((await h.send('verify_appointment_customer', { challenge_id: replaced.challenge_id })).body.status).toBe('invalid_verification');
    h.capture.code = h.sender.sendSms.mock.calls.at(-1)![0].body.match(/\b\d{6}\b/)![0];
    h.clock.time = new Date(+h.clock.time + 300001);
    expect((await h.send('verify_appointment_customer', { challenge_id: pending.challenge_id })).body.status).toBe('invalid_verification');
    const auth = await h.verify();
    expect((await h.send('lookup_appointment', { authorization: auth }, [], foreign)).body.status).toBe('verification_required');
    const row = await h.db.prisma.appointmentVerification.findUniqueOrThrow({ where: { authorization: auth } });
    expect(h.logs.join('')).not.toContain(h.sender.sendSms.mock.calls.at(-1)![0].body);
    expect(h.logs.join('')).not.toContain(phone);
    expect(await h.db.prisma.smsNotification.count({ where: { businessId: h.id } })).toBe(0);
    expect((await h.send('verify_appointment_customer', { challenge_id: row.id })).body.status).toBe('invalid_verification');
    h.clock.time = new Date(+h.clock.time + 600001);
    expect((await h.send('lookup_appointment', { authorization: auth })).body.status).toBe('verification_required');
    h.sender.sendSms.mockRejectedValueOnce(Error('provider offline'));
    h.clock.time = new Date(+h.clock.time + 3600001);
    const failed = (await h.start()).body;
    expect(failed.status).toBe('verification_started');
    expect((await h.send('verify_appointment_customer', { challenge_id: failed.challenge_id })).body.status).toBe('invalid_verification');
  });
  it('preserves the original appointment on conflict, reconciles a move and a lost cancellation, and invalidates revision-bound notices', async () => {
    const h = await fixture('bicycle', { private: true });
    const original = await h.book(), another = await h.book(2);
    const authorization = await h.verify(), appointment_id = original.appointment_id;
    expect((await h.send('lookup_appointment', { authorization })).body.appointments).toHaveLength(2);
    const fetch = () => h.db.prisma.appointment.findUniqueOrThrow({ where: { id: appointment_id } });
    const before = await fetch();
    const replacement = (await h.search({ authorization, appointment_id, date: '2026-10-19' })).body.available_slots[0];
    const prep = async (action: string, slot?: string) => (await h.send('prepare_action', { action, request_id: randomUUID(), authorization, appointment_id, slot_id: slot })).body;
    const refused = await prep('RESCHEDULE_APPOINTMENT', replacement.slot_id);
    h.calendar.busyIntervals.push({ start: new Date(replacement.start), end: new Date(replacement.end) });
    expect((await h.execute('reschedule_appointment', refused)).body.status).toBe('booking_conflict');
    expect((await fetch()).startTime).toEqual(before.startTime);
    h.calendar.busyIntervals = [];
    const notice = await h.db.prisma.smsNotification.create({ data: { appointmentId: appointment_id, businessId: h.id, eventKey: 'reminder-1', recipient: phone, body: 'synthetic' } });
    const move = h.calendar.move.bind(h.calendar), moveSpy = vi.spyOn(h.calendar, 'move').mockImplementationOnce(async (...args) => {
      await move(...args);
      throw Error('timeout');
    });
    const proposed = await prep('RESCHEDULE_APPOINTMENT', replacement.slot_id);
    expect((await h.execute('reschedule_appointment', proposed)).body.status).toBe('uncertain_outcome');
    const changed = (await h.send('get_action_status', { action_token: proposed.action_token }, [], h.id, h.otherApp)).body;
    expect(changed).toMatchObject({ status: 'rescheduled', revision: 2 });
    expect((await h.execute('reschedule_appointment', proposed)).body).toEqual(changed);
    expect(moveSpy).toHaveBeenCalledTimes(1);
    expect((await h.db.prisma.smsNotification.findUniqueOrThrow({ where: { id: notice.id } })).state).toBe('INVALIDATED');
    expect((await fetch()).startTime.toISOString()).toBe(new Date(replacement.start).toISOString());
    expect((await prep('RESCHEDULE_APPOINTMENT', replacement.slot_id)).status).toBe('stale_slot');
    const cancel = await prep('CANCEL_APPOINTMENT');
    const remove = h.calendar.cancel.bind(h.calendar), deleteSpy = vi.spyOn(h.calendar, 'cancel').mockImplementationOnce(async (...args) => {
      await remove(...args);
      throw Error('timeout');
    });
    const results = await Promise.all([h.execute('cancel_appointment', cancel), h.execute('cancel_appointment', cancel, h.id, h.otherApp)]);
    expect(results.map(r => r.body.status).sort()).toEqual(['cancelled', 'uncertain_outcome']);
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(await fetch()).toMatchObject({ status: 'CANCELLED', revision: 3 });
    const changes = await h.db.prisma.appointmentChange.findMany({ where: { appointmentId: appointment_id }, orderBy: { revision: 'asc' } });
    expect(changes.map(c => c.notificationIntent)).toEqual([null, 'appointment_rescheduled', 'appointment_cancelled']);
    expect((await h.send('lookup_appointment', { authorization })).body.appointments[0].appointment_id).toBe(another.appointment_id);
  });
  it('releases both consented texts for two separate bookings after the owning call ends', async () => {
    const h = await fixture();
    for (let i = 0; i < 2; i++) {
      const p = (await h.prepare((await h.search()).body.available_slots[0].slot_id, { sms_consent: true })).body;
      expect((await h.execute('create_appointment', p)).body.status).toBe('confirmed');
    }
    const worker = new NotificationRepository(h.db.prisma);
    expect(await worker.claimNext()).toBeNull();
    await h.store.recordWebhook({ businessId: h.id, callId: h.id, event: 'call_ended', rank: 2, status: 'ended' });
    const first = await worker.claimNext(), second = await worker.claimNext();
    expect(first?.recipient).toBe(phone);
    expect(second?.recipient).toBe(phone);
    expect(first?.id).not.toBe(second?.id);
    expect(await worker.claimNext()).toBeNull();
  });
  it('recovers a database failure after calendar insertion, rejects changed external events and preserves the reservation', async () => {
    const h = await fixture('bicycle', { private: true });
    const p = (await h.prepare((await h.search()).body.available_slots[0].slot_id)).body;
    vi.spyOn(h.store, 'confirm').mockRejectedValueOnce(Error('interrupted commit'));
    expect((await h.execute('create_appointment', p)).body.status).toBe('uncertain_outcome');
    const booked = (await h.send('get_action_status', { action_token: p.action_token }, [], h.id, h.otherApp)).body;
    expect(booked.status).toBe('confirmed');
    expect(h.calendar.inserts).toBe(1);
    const authorization = await h.verify(), appointment_id = booked.appointment_id;
    const cancel = (await h.send('prepare_action', { action: 'CANCEL_APPOINTMENT', request_id: 'cancel', authorization, appointment_id })).body;
    const event = [...h.calendar.events.values()][0]!;
    h.calendar.events.set(event.id, { ...event, etag: 'changed-elsewhere' });
    expect((await h.execute('cancel_appointment', cancel)).body.status).toBe('staff_review_required');
    expect(h.calendar.events.size).toBe(1);
    expect(await h.db.prisma.appointment.findUniqueOrThrow({ where: { id: appointment_id } })).toMatchObject({ revision: 1, status: 'CONFIRMED' });
  });
  it('applies change permission, estimate prerequisite, manual verification fallback and missing address policy', async () => {
    const h = await fixture('bicycle', { private: true, changes: false }), booked = await h.book(), authorization = await h.verify();
    for (const action of ['CANCEL_APPOINTMENT', 'RESCHEDULE_APPOINTMENT']) {
      expect((await h.send('prepare_action', { action, request_id: randomUUID(), authorization, appointment_id: booked.appointment_id })).body.status).toBe('staff_review_required');
    }
    const p = await fixture('painting', { estimate: true });
    expect((await p.send('check_availability', { service_ids: p.serviceIds })).body).toMatchObject({ status: 'missing_information', reason: 'service_address' });
    const slot = (await p.search()).body.available_slots[0];
    expect((await p.prepare(slot.slot_id)).body).toMatchObject({ status: 'missing_information', reason: 'estimate_id' });
    expect((await p.prepare(slot.slot_id, { estimate_id: randomUUID() })).body.status).toBe('policy_restriction');
  });
  it('reconciles a previously deleted owned event and excludes other overlapping events during replacement search', async () => {
    const h = await fixture('bicycle', { private: true }), booked = await h.book(), authorization = await h.verify();
    const a = await h.db.prisma.appointment.findUniqueOrThrow({ where: { id: booked.appointment_id } });
    const args = { authorization, appointment_id: a.id };
    const initial = (await h.search(args)).body.available_slots;
    expect(initial.some((s: { start: string }) => Date.parse(s.start) < +a.endTime)).toBe(true);
    h.calendar.busyIntervals.push({ start: a.startTime, end: a.endTime });
    expect((await h.search(args)).body.available_slots.every((s: { start: string }) => Date.parse(s.start) >= +a.endTime)).toBe(true);
    h.calendar.events.delete(a.googleCalendarEventId);
    const cancel = (await h.send('prepare_action', { action: 'CANCEL_APPOINTMENT', request_id: 'cancel', ...args })).body;
    const del = vi.spyOn(h.calendar, 'cancel');
    expect((await h.execute('cancel_appointment', cancel)).body.status).toBe('cancelled');
    expect(del).not.toHaveBeenCalled();
    expect((await h.execute('cancel_appointment', cancel)).body.revision).toBe(2);
  });
  it('serializes a cancel racing a move prepared in another verified call', async () => {
    const h = await fixture('bicycle', { private: true }), booked = await h.book(), appointment_id = booked.appointment_id;
    const authorization = await h.verify();
    const replacement = (await h.search({ authorization, appointment_id, date: '2026-10-19' })).body.available_slots[0];
    const move = (await h.send('prepare_action', { request_id: 'move', action: 'RESCHEDULE_APPOINTMENT', authorization, appointment_id, slot_id: replacement.slot_id })).body;
    const other = 'parallel-change';
    await h.send('get_business_information', {}, [], other);
    h.clock.time = new Date(+h.clock.time + 61000);
    const otherAuth = await h.verify(other);
    const cancel = (await h.send('prepare_action', { request_id: 'cancel', action: 'CANCEL_APPOINTMENT', authorization: otherAuth, appointment_id }, [], other)).body;
    const results = await Promise.all([h.execute('reschedule_appointment', move), h.execute('cancel_appointment', cancel, other, h.otherApp)]);
    expect(results.filter(r => ['rescheduled', 'cancelled'].includes(r.body.status))).toHaveLength(1);
    expect((await h.db.prisma.appointment.findUniqueOrThrow({ where: { id: appointment_id } })).revision).toBe(2);
  });
}
