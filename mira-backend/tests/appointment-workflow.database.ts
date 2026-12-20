import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import request from 'supertest';
import twilio from 'twilio';
import type { createDatabase } from '../src/config/database.js';
import { createStore } from '../src/config/store.js';
import { createApp } from '../src/app.js';
import { secretHash } from '../src/middleware/auth.js';
import { PostgresBookingLock } from '../src/modules/appointments/booking-lock.js';
import { ConfigurationService } from '../src/modules/configuration/configuration.service.js';
import pino from 'pino';
import { NotificationRepository, recipientResource } from '../src/modules/notifications/notification.repository.js';
import { SmsDispatcher } from '../src/modules/notifications/notification.service.js';
import { FakeCalendar, now, signedTool, testEnv } from './helpers.js';
import { fixtureRows, makeWorkbook } from './fixtures/configuration.js';
import type { CallContext } from '../src/types/domain.js';
import { appointmentVerificationPath } from '../src/modules/appointments/verification.js';

type Db = ReturnType<typeof createDatabase>;
type Turns = NonNullable<CallContext['turns']>;
type SignedTurns = (Turns[number] & {
  metadata?: { interrupted?: boolean; is_backchannel?: boolean };
  words?: { start?: number; end?: number }[];
})[];
const phone = '+15195550123', otherPhone = '+15195550124';
const platformSender = '+15195550133';
const affirmative = (question: string, answer = 'Yes'): Turns => [{ role: 'agent', content: question }, { role: 'user', content: answer }];

export function appointmentWorkflowTests(databases: () => [Db, Db], tenant: (id: string) => Promise<unknown>) {
  let inboundSequence = 0;
  type Prepared = { action_token: string; question: string; sms_questions?: { question: string; purpose: string }[] };
  async function fixture(industry: 'painting' | 'bicycle' = 'bicycle', options: {
    private?: boolean, changes?: boolean, extraType?: boolean, estimate?: boolean, area?: boolean, communications?: Record<string, string>,
  } = {}) {
    const [db, peer] = databases();
    const id: string = randomUUID();
    await tenant(id);
    const calendar = new FakeCalendar(), clock = { time: now() };
    const logs: string[] = [];
    const logger = pino({ level: 'info' }, { write: line => { logs.push(line); } });
    const providerMessages = new Map<string, { sid: string; status: string; from: string; to: string; dateCreated: Date }>();
    const sender = { sendSms: vi.fn(async (_input: { to: string, body: string, submissionId?: string }) => ({
      sid: 'SM' + randomUUID().replaceAll('-', ''), status: 'queued',
    })), readMessage: vi.fn(async (sid: string) => providerMessages.get(sid)!) };
    const env = {
      ...testEnv(),
      SMS_ENABLED: true,
      ...(options.communications || options.private ? { TWILIO_PHONE_NUMBER: platformSender, TWILIO_ACCOUNT_SID: 'AC' + '1'.repeat(32),
        TWILIO_AUTH_TOKEN: 'signed-fixture-only', TWILIO_WEBHOOK_ORIGIN: 'https://staging.example.test' } : {}),
      AREA_TOKEN_SECRET: 'test-area-secret-at-least-thirty-two-chars',
      APPOINTMENT_OTP_SECRET: 'test-otp-secret-at-least-thirty-two-chars'
    };
    const store = createStore(db.prisma);
    const launch = (connection: Db, verificationEnabled = options.private) => createApp({
      db: connection.prisma,
      store: connection === db ? store : createStore(connection.prisma),
      env: { ...env, APPOINTMENT_VERIFICATION_ORIGIN: verificationEnabled ? 'https://staging.example.test' : undefined },
      calendar,
      lock: new PostgresBookingLock(connection.lockPool, 5000),
      logger,
      now: () => clock.time,
      notifications: { wake: () => { } },
      twilioSms: sender,
    });
    const app = launch(db), otherApp = launch(peer);
    const inbound = '+1519555' + String(2000 + ++inboundSequence);
    if (options.communications) await db.prisma.businessPhoneNumber.create({ data: { businessId: id, number: inbound } });
    const send = (tool: string, args: object = {}, turns: SignedTurns | null = [], call = id, server = app) =>
      signedTool(server, tool, args, { key: id, call: { agent_id: 'agent-' + id, call_id: call, transcript_object: turns,
        ...(options.communications ? { call_type: 'phone_call', direction: 'inbound', from_number: phone, to_number: inbound } : {}) } });
    await db.prisma.businessApiKey.create({ data: { businessId: id, kind: 'tools', label: 'test', secretHash: secretHash(id) } });
    await db.prisma.googleCalendarConnection.update({ where: { businessId: id }, data: { status: 'CONNECTED', googleSubject: id, selectedCalendarId: 'calendar-' + id } });
    const config = new ConfigurationService(db.prisma, new PostgresBookingLock(db.lockPool, 5000), 'sandbox');
    const publish = async (label: string, previous: string | null = null) => {
      const rows = fixtureRows(industry, label);
      rows['Business Info'] = rows['Business Info']!.filter(([key]) => key !== 'knowledge_version');
      for (const [key, value] of Object.entries(options.communications ?? {})) {
        rows['Business Info'] = [...rows['Business Info']!.filter(([field]) => field !== key), [key, value]];
      }
      if (options.area) {
        rows['Business Info']!.push(['service_area_check_enabled', 'true']);
        rows['Service Areas']!.push(['GROUND', 'CA', 'ON', 'Cambridge', 'N1R', 'true', 'S001']);
      }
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
    const match = await send('resolve_service_request', { purpose: 'information', service_query: industry === 'bicycle' ? 'bike tune-up' : 'walls' }).expect(200);
    const serviceIds: string[] = match.body.matches.map((s: { service_id: string }) => s.service_id);
    const search = (args: object = {}, call = id) => send('check_availability', {
      service_ids: serviceIds,
      appointment_type_id: 'VISIT',
      ...(industry === 'painting' ? { service_address: '1 Example St' } : {}),
      ...args
    }, [], call);
    const prepare = (slot: string, args: object = {}, call = id, turns: SignedTurns = []) => send('prepare_action', {
      action: 'CREATE_APPOINTMENT',
      request_id: randomUUID(),
      customer_name: 'Fixture caller',
      customer_phone: phone,
      slot_id: slot,
      ...args
    }, turns, call);
    const execute = (p: Prepared, call = id, server = app, sms: string[] = []) => send('commit_action',
      { action_token: p.action_token }, [
        ...(p.sms_questions ?? []).filter(q => sms.includes(q.purpose)).flatMap(q => affirmative(q.question)), ...affirmative(p.question),
      ], call, server);
    const repository = (connection = db) => new NotificationRepository(connection.prisma, {
      lock: new PostgresBookingLock(connection.lockPool, 5000), store: createStore(connection.prisma),
      sender: platformSender, now: () => clock.time, fixturesAllowed: true,
    });
    const worker = (connection = db) => new SmsDispatcher(repository(connection), sender, logger);
    const twilioPost = (path: string, input: Record<string, string>, signed = true) => {
      const form = { AccountSid: env.TWILIO_ACCOUNT_SID!, ...input };
      const signature = twilio.getExpectedTwilioSignature(env.TWILIO_AUTH_TOKEN!, env.TWILIO_WEBHOOK_ORIGIN! + path, form);
      return request(app).post(path).type('form').set('X-Twilio-Signature', signed ? signature : 'wrong').send(form);
    };
    const book = async (index = 0, customerPhone = phone) => {
      const slots = (await search().expect(200)).body.available_slots;
      const p = (await prepare(slots[index].slot_id, { customer_phone: customerPhone }).expect(200)).body;
      const result = (await execute(p).expect(200)).body;
      expect(result.status).toBe('confirmed');
      return result;
    };
    let consentSequence = 0;
    const start = (number = phone, call = id, consent = ++consentSequence) => send('access_appointments', { phone: number }, [
      { role: 'user', content: `Verification request ${consent}` },
      ...affirmative('May I send a verification text to the number ending in ' + number.slice(-4) + '?'),
    ], call);
    const smsLink = (message = sender.sendSms.mock.calls.at(-1)![0].body) => new URL(message.match(/https:\/\/\S+/)![0]);
    const confirmLink = (link: URL, server = app) => {
      const [challenge_id, token] = link.hash.slice(1).split('.');
      return request(server).post(link.pathname).send({ challenge_id, token });
    };
    const waitForLink = async (challenge: string) => {
      await vi.waitFor(async () => {
        const row = await db.prisma.appointmentVerification.findUniqueOrThrow({ where: { id: challenge } });
        expect(row.codeDigest).toMatch(/^link:[a-f0-9]{64}$/);
      }, { timeout: 5000 });
      return smsLink();
    };
    const verify = async (call = id, number = phone) => {
      const challenge = (await start(number, call).expect(200)).body.challenge_id;
      await confirmLink(await waitForLink(challenge)).expect(200);
      const r = await send('access_appointments', { include_appointments: false, challenge_id: challenge }, [], call).expect(200);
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
      smsLink,
      confirmLink,
      waitForLink,
      repository,
      worker,
      twilioPost,
      providerMessages,
      env,
      serviceIds,
      send,
      search,
      prepare,
      execute,
      book,
      verify,
      start,
      publish,
      version,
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
    expect((await b.execute(p)).body.status).toBe('stale_action');
    await a.send('commit_action', { action_token: p.action_token, kind: 'CANCEL_APPOINTMENT' }).expect(400);
    const createConflictCheck = vi.spyOn(a.calendar, 'busy');
    const x = (await a.execute(p)).body, y = (await b.execute(q)).body;
    expect(x.status).toBe('confirmed');
    expect(y.status).toBe('confirmed');
    expect(createConflictCheck).toHaveBeenCalledTimes(1);
    const authA = await a.verify(), authB = await b.verify();
    const foreignChallenge = a.smsLink().hash.slice(1).split('.')[0];
    expect((await b.send('access_appointments', { include_appointments: false, challenge_id: foreignChallenge })).body.status).toBe('invalid_verification');
    expect((await b.send('access_appointments', { authorization: authA })).body.status).toBe('verification_required');
    expect((await b.send('access_appointments', { authorization: authB })).body.appointments.map((v: { appointment_id: string }) => v.appointment_id)).toEqual([y.appointment_id]);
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
    expect((await h.send('commit_action', { action_token: p.action_token })).body.status).toBe('confirmation_required');
    await h.send('commit_action', { action_token: p.action_token, confirmed: true }).expect(400);
    await h.send('commit_action', { action_token: p.action_token, appointment_start: '2026-10-12T11:00:00Z' }).expect(400);
    const corrected = (await h.prepare(slot, { customer_name: 'Corrected Name' })).body;
    expect((await h.execute(p)).body.status).toBe('withdrawn');
    expect((await h.send('commit_action', { action_token: corrected.action_token }, affirmative(p.question))).body)
      .toMatchObject({ status: 'confirmation_required', action_token: corrected.action_token });
    const q = (await h.prepare(slot)).body;
    expect((await h.send('prepare_action', { action: 'WITHDRAW', request_id: 'withdraw', action_token: q.action_token })).body.status).toBe('withdrawn');
    const stale = (await h.prepare(slot)).body;
    h.clock.time = new Date(+h.clock.time + 300001);
    expect((await h.execute(stale)).body.status).toBe('action_expired');
    expect(h.calendar.inserts).toBe(0);
  });
  it('repeats an interrupted readback with the same token and books once after fresh confirmation', async () => {
    const h = await fixture(), slot = (await h.search()).body.available_slots[0].slot_id;
    const earlier = (await h.prepare(slot)).body;
    const history = affirmative(earlier.question);
    const p = (await h.prepare(slot, { request_id: 'readback-retry' }, h.id, history)).body;
    const args = { action_token: p.action_token };
    const execute = (turns: SignedTurns | null, server = h.app) => h.send('commit_action', args, turns, h.id, server);
    const pending = { status: 'confirmation_required', action_token: p.action_token };
    expect(p.question).toBe(earlier.question);
    expect((await execute(history).expect(200)).body).toMatchObject(pending);
    expect((await execute([...history, { role: 'agent', content: p.question }]).expect(200)).body).toMatchObject(pending);
    expect((await execute([...history, ...affirmative('Is that the right number?', 'Sure')]).expect(200)).body).toMatchObject(pending);
    expect((await execute(null).expect(200)).body).toMatchObject({ status: 'staff_review_required' });

    const interrupted: SignedTurns = [
      ...history, { role: 'agent', content: p.question, metadata: { interrupted: true }, words: [{ start: 5, end: 10 }] },
      { role: 'user', content: 'Yeah', words: [{ start: 8, end: 8.5 }] },
    ];
    expect((await execute(interrupted).expect(200)).body).toMatchObject(pending);
    const confirmed = [...interrupted, ...affirmative(p.question, 'Yes, but maybe later.')];
    expect((await execute(confirmed).expect(200)).body).toMatchObject(pending);
    expect(h.calendar.inserts).toBe(0);
    expect(await h.db.prisma.appointment.count({ where: { businessId: h.id } })).toBe(0);

    const clean = [...confirmed, ...affirmative(p.question.toUpperCase().replaceAll(' ', '  ').replace(/\?$/, '!'), ' oKaY! ')];
    clean[1] = { role: 'user', content: ' YES! ' };
    await execute(clean).set('x-retell-signature', 'invalid').expect(401);
    const [first, repeat] = await Promise.all([execute(clean).expect(200), execute(clean, h.otherApp).expect(200)]);
    expect(first.body).toMatchObject({ status: 'confirmed' });
    expect(repeat.body).toEqual(first.body);
    expect(h.calendar.inserts).toBe(1);
    expect(await h.db.prisma.appointmentChange.count({ where: { businessId: h.id } })).toBe(1);

    const diagnostics = h.logs.map(line => JSON.parse(line)).filter(entry => entry.msg === 'Prepared action confirmation failed');
    expect(diagnostics.map(entry => entry.reason)).toEqual(expect.arrayContaining([
      'readback_missing', 'readback_interrupted', 'reply_missing', 'reply_unclear', 'transcript_unavailable',
    ]));
    for (const entry of diagnostics) {
      expect(entry).toEqual({ level: expect.any(Number), time: expect.any(Number), pid: expect.any(Number), hostname: expect.any(String),
        msg: 'Prepared action confirmation failed', requestId: expect.any(String), tool: 'commit_action', reason: expect.any(String) });
    }
  });
  it('retires a refused, corrected, or mismatched proposal even if a later request includes a clean readback', async () => {
    const h = await fixture(), slots = (await h.search()).body.available_slots;
    const prefix: Turns = [{ role: 'user', content: 'The first slot works.' }];
    const prepare = (slot = slots[0].slot_id, name = 'Fixture caller') => h.prepare(slot, { customer_name: name }, h.id, prefix);
    const execute = (p: Prepared, turns: Turns) => h.send('commit_action', { action_token: p.action_token }, turns).expect(200);

    const refused = (await prepare()).body;
    expect((await execute(refused, [...prefix, ...affirmative(refused.question, 'No, thanks.')])).body.status).toBe('withdrawn');
    expect((await execute(refused, [...prefix, ...affirmative(refused.question)])).body.status).toBe('withdrawn');

    const old = (await prepare()).body;
    const correction = [...prefix, ...affirmative(old.question, 'Actually, can we make it Friday instead?')];
    expect((await execute(old, [...correction, ...affirmative(old.question)])).body.status).toBe('withdrawn');

    const mismatched = (await prepare()).body;
    const changedHistory: Turns = [{ role: 'user', content: 'The second slot works.' }];
    expect((await execute(mismatched, [...changedHistory, ...affirmative(mismatched.question)])).body.status).toBe('withdrawn');
    expect((await execute(mismatched, [...prefix, ...affirmative(mismatched.question)])).body.status).toBe('withdrawn');
    expect(h.calendar.inserts).toBe(0);

    const corrected = (await h.prepare(slots[1].slot_id, { customer_name: 'Corrected caller' }, h.id, correction)).body;
    expect((await execute(corrected, [...correction, ...affirmative(old.question)])).body.status).toBe('confirmation_required');
    expect((await execute(corrected, [...correction, ...affirmative(corrected.question, 'Sounds good.')])).body.status).toBe('confirmed');
    expect(h.calendar.inserts).toBe(1);
    expect([...h.calendar.events.values()][0]?.start.toISOString()).toBe(new Date(slots[1].start).toISOString());
  });
  it('books after separate SMS consent and queues only the explicitly consented purpose', async () => {
    const h = await fixture('bicycle', { communications: { sms_updates_enabled: 'true', reminders_enabled: 'true' } });
    const p: Prepared = (await h.prepare((await h.search()).body.available_slots[0].slot_id)).body;
    expect(p.sms_questions?.map(q => q.purpose)).toEqual(['appointment_updates', 'reminders']);
    const updates = p.sms_questions![0]!.question;
    const reminder = p.sms_questions![1]!.question;
    const args = { action_token: p.action_token };
    expect((await h.send('commit_action', args, affirmative(updates)).expect(200)).body.status).toBe('confirmation_required');
    expect(await h.db.prisma.smsConsent.count({ where: { businessId: h.id } })).toBe(0);

    const turns = [...affirmative(updates.toUpperCase().replace(/\?$/, '.'), ' Yes, please! '),
      ...affirmative(reminder, 'No, thanks.'), ...affirmative(p.question, 'Sure.')];
    const result = (await h.send('commit_action', args, turns).expect(200)).body;
    expect(result.status).toBe('confirmed');
    expect(await h.db.prisma.smsConsent.findMany({ where: { businessId: h.id }, select: { purpose: true, granted: true } })).toEqual([
      { purpose: 'appointment_updates', granted: true },
    ]);
    expect(await h.db.prisma.smsNotification.findMany({ where: { businessId: h.id }, select: { eventKey: true } }))
      .toEqual([{ eventKey: 'booking-confirmation' }]);
  });
  it('serializes competing calls, recovers lost create responses after restart, and preserves post-call SMS', async () => {
    const h = await fixture('bicycle', { communications: { sms_updates_enabled: 'true' } }), other = 'another-call';
    await h.send('get_business_information', {}, [], other);
    const a = (await h.prepare((await h.search()).body.available_slots[0].slot_id)).body;
    const b = (await h.prepare((await h.search({}, other)).body.available_slots[0].slot_id, {}, other)).body;
    const insert = h.calendar.insert.bind(h.calendar);
    vi.spyOn(h.calendar, 'insert').mockImplementationOnce(async (...args) => {
      await insert(...args);
      throw Error('lost response');
    });
    const first = await h.execute(a, h.id, h.app, ['appointment_updates']);
    expect(first.body.status).toBe('uncertain_outcome');
    const [x, y] = await Promise.all([h.send('get_action_status', { action_token: a.action_token }, [], h.id, h.otherApp), h.execute(a)]);
    expect(x.body.status).toBe('confirmed');
    expect(y.body).toEqual(x.body);
    expect((await h.execute(b, other)).body.status).toBe('booking_conflict');
    expect(h.calendar.inserts).toBe(1);
    expect(await h.db.prisma.smsNotification.count({ where: { businessId: h.id, state: 'PENDING', eventKey: 'booking-confirmation' } })).toBe(1);
    expect(await h.db.prisma.appointmentChange.count({ where: { businessId: h.id } })).toBe(1);
  });
  it('requires consent and a private, single-use SMS link, then retrieves the same call-bound authorization on retry', async () => {
    const h = await fixture('bicycle', { private: true });
    await h.book();
    const foreign = 'different-call';
    await h.send('get_business_information', {}, [], foreign);
    expect((await h.send('get_business_information')).body.capabilities.customer_verification).toBe(true);
    expect((await h.send('access_appointments', { phone })).body.status).toBe('missing_information');
    const publicApp = h.launch(h.db, false);
    expect((await h.send('get_business_information', {}, [], h.id, publicApp)).body.capabilities.customer_verification).toBe(false);
    expect((await h.send('access_appointments', { phone }, [], h.id, publicApp)).body.status).toBe('staff_review_required');
    await request(publicApp).get(appointmentVerificationPath).expect(404);
    expect(h.sender.sendSms).not.toHaveBeenCalled();
    const unknown = (await h.start(otherPhone)).body;
    expect(unknown.status).toBe('verification_started');
    expect(h.sender.sendSms).not.toHaveBeenCalled();
    h.clock.time = new Date(+h.clock.time + 61000);
    const c = (await h.start(phone, h.id, 10)).body;
    expect(c.status).toBe(unknown.status);
    expect((await h.start(phone, h.id, 10)).body).toEqual(c);
    expect((await h.start()).body).toMatchObject({ status: 'verification_started', challenge_id: expect.not.stringMatching(c.challenge_id) });
    const link = await h.waitForLink(c.challenge_id);
    expect(h.sender.sendSms).toHaveBeenCalledTimes(1);
    expect(h.sender.sendSms.mock.calls[0]![0].to).toBe(phone);
    expect(link.href).toMatch(new RegExp('^https://staging\\.example\\.test' + appointmentVerificationPath + '#'));
    const token = link.hash.split('.')[1]!;
    const saved = await h.db.prisma.appointmentVerification.findUniqueOrThrow({ where: { id: c.challenge_id } });
    expect(JSON.stringify(saved)).not.toContain(token);
    const page = await request(h.app).get(link.pathname).set('Host', 'preview.example.test').expect(200);
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(page.text).toContain('Confirm verification');
    expect(page.text).not.toContain(token);
    expect((await h.send('access_appointments', { include_appointments: false, challenge_id: c.challenge_id })).body.status).toBe('invalid_verification');
    const wrong = new URL(link);
    wrong.hash = c.challenge_id + '.' + 'A'.repeat(43);
    await h.confirmLink(wrong).expect(400);
    const confirmations = await Promise.all([h.confirmLink(link), h.confirmLink(link, h.otherApp)]);
    expect(confirmations.map(response => response.status).sort()).toEqual([200, 400]);
    expect(confirmations.find(response => response.status === 200)?.body).toEqual({ verified: true });
    expect((await h.send('access_appointments', { include_appointments: false, challenge_id: c.challenge_id }, [], foreign)).body.status).toBe('invalid_verification');
    const grant = (await h.send('access_appointments', { include_appointments: false, challenge_id: c.challenge_id })).body;
    expect(grant.status).toBe('verified');
    expect((await h.send('access_appointments', { include_appointments: false, challenge_id: c.challenge_id })).body).toEqual(grant);
    expect((await h.send('access_appointments', { authorization: grant.authorization }, [], foreign)).body.status).toBe('verification_required');
    expect(h.logs.join('')).not.toContain(token);
    expect(h.logs.join('')).not.toContain(phone);
    expect(await h.db.prisma.smsNotification.count({ where: { businessId: h.id } })).toBe(0);
    h.clock.time = new Date(+h.clock.time + 600001);
    expect((await h.send('access_appointments', { include_appointments: false, challenge_id: c.challenge_id })).body.status).toBe('invalid_verification');
    expect((await h.send('access_appointments', { authorization: grant.authorization })).body.status).toBe('verification_required');
  });

  it('rejects superseded, expired and undelivered links and preserves attempt limits', async () => {
    const h = await fixture('bicycle', { private: true });
    await h.book();
    const replaced = await h.waitForLink((await h.start()).body.challenge_id);
    h.clock.time = new Date(+h.clock.time + 61000);
    const pending = (await h.start()).body;
    await h.confirmLink(replaced).expect(400);
    const expired = await h.waitForLink(pending.challenge_id);
    h.clock.time = new Date(+h.clock.time + 300001);
    await h.confirmLink(expired).expect(400);
    expect((await h.send('access_appointments', { include_appointments: false, challenge_id: pending.challenge_id })).body.status).toBe('invalid_verification');
    const limited = (await h.start()).body;
    const active = await h.waitForLink(limited.challenge_id);
    const wrong = new URL(active);
    wrong.hash = limited.challenge_id + '.' + 'A'.repeat(43);
    for (let i = 0; i < 5; i++) await h.confirmLink(wrong).expect(400);
    await h.confirmLink(active).expect(400);
    h.sender.sendSms.mockRejectedValueOnce(Error('provider offline'));
    h.clock.time = new Date(+h.clock.time + 3600001);
    const failed = (await h.start()).body;
    expect(failed.status).toBe('verification_started');
    await vi.waitFor(() => expect(h.logs.join('')).toContain('VERIFICATION_SMS_FAILED'), { timeout: 5000 });
    await h.confirmLink(h.smsLink()).expect(400);
    expect((await h.send('access_appointments', { include_appointments: false, challenge_id: failed.challenge_id })).body.status).toBe('invalid_verification');
  });

  it('honors Twilio sender suppression even after affirmative verification consent', async () => {
    const h = await fixture('bicycle', { private: true });
    await h.book();
    await h.db.prisma.smsSenderSuppression.create({ data: {
      sender: platformSender, recipient: phone, blocked: true, consentAfter: new Date(+h.clock.time - 60000),
    } });
    const suppressionRead = vi.spyOn(h.db.prisma.smsSenderSuppression, 'findUnique');
    const challenge = (await h.start().expect(200)).body;
    expect(challenge.status).toBe('verification_started');
    await vi.waitFor(() => expect(suppressionRead).toHaveBeenCalledTimes(1), { timeout: 5000 });
    const smsLock = new PostgresBookingLock(h.db.lockPool, 5000);
    await smsLock.withLock(recipientResource(platformSender, phone), async () => {
      expect(h.sender.sendSms).not.toHaveBeenCalled();
    });
    expect((await h.send('access_appointments', { include_appointments: false, challenge_id: challenge.challenge_id }).expect(200)).body.status).toBe('invalid_verification');
  });
  it('consents, sends a link, and returns the first page on the third access request', async () => {
    const h = await fixture('bicycle', { private: true });
    const booked = await h.book();
    const access = { phone };
    const consent = await h.send('access_appointments', access).expect(200);
    expect(consent.body).toEqual({ status: 'missing_information', reason: expect.stringMatching(/verification text/) });
    expect(h.sender.sendSms).not.toHaveBeenCalled();
    const challenge = await h.send('access_appointments', access, affirmative(consent.body.reason)).expect(200);
    await h.confirmLink(await h.waitForLink(challenge.body.challenge_id)).expect(200);
    const result = await h.send('access_appointments', {
      challenge_id: challenge.body.challenge_id, include_appointments: true,
    }).expect(200);
    expect(result.body).toMatchObject({ status: 'appointments', authorization: expect.any(String), expires_at: expect.any(String),
      appointments: [{ appointment_id: booked.appointment_id, service_ids: h.serviceIds }], next_cursor: null });
    expect(result.body.appointments[0]).not.toHaveProperty('phone');
    expect(result.body.appointments[0]).not.toHaveProperty('service_address');
    expect(h.sender.sendSms).toHaveBeenCalledTimes(1);
    for (const args of [{}, { phone, authorization: result.body.authorization }, { challenge_id: challenge.body.challenge_id },
      { authorization: result.body.authorization, include_appointments: false }]) {
      await h.send('access_appointments', args).expect(400);
    }
  });

  it('applies a Cambridge area proof to a confirmed appointment across equivalent province spellings', async () => {
    const h = await fixture('painting', { area: true, private: true });
    const location = { country: 'CA', region: 'ON', city: 'Cambridge', postal_code: 'N1R 1A1' };
    const evidence = { ...location, region: '  oNTARIO  ', city: '  CAMBRIDGE ', postal_code: 'n1r\t1a1' };
    const verify = async (fields?: object) => {
      const { body } = await h.send('resolve_service_request', { purpose: 'booking', service_ids: h.serviceIds, location: fields }).expect(200);
      expect(body).toMatchObject({ status: 'supported', matches: h.serviceIds.map(service_id => ({ service_id })) });
      return body.coverage;
    };
    expect(await verify()).toMatchObject({ status: 'missing_location', missing_fields: ['country'] });
    const long = await verify(evidence), short = await verify(location);
    expect(long.service_area.area_token).toEqual(short.service_area.area_token);
    expect(long.status).toBe('supported');
    expect((await verify({ ...location, city: 'Waterloo' })).status).toBe('unsupported');
    expect((await verify({ ...location, postal_code: 'N2L 1A1' })).status).toBe('unsupported');
    const slots = (await h.search({ service_area: { location, area_token: long.service_area.area_token } }).expect(200)).body;
    expect(slots.status).toBe('available');
    const action = (await h.prepare(slots.available_slots[0].slot_id).expect(200)).body;
    const booked = (await h.execute(action).expect(200)).body;
    expect(booked.status).toBe('confirmed');
    await h.db.prisma.appointmentServiceItem.deleteMany({ where: { appointmentId: booked.appointment_id, businessId: h.id } });
    const authorization = await h.verify();
    const appointment_id = booked.appointment_id;
    const otherArea = await verify({ ...location, postal_code: 'N1R 2B2' });
    expect(otherArea.status).toBe('supported');
    expect((await h.search({ appointment_id, authorization, service_area: otherArea.service_area }).expect(200)).body)
      .toMatchObject({ status: 'policy_restriction', reason: 'original_service_location' });
    const sameArea = await verify(location);
    const replacement = (await h.search({
      appointment_id, authorization, date: '2026-10-19', service_area: sameArea.service_area,
    }).expect(200)).body.available_slots[0];
    const plan = (await h.send('prepare_action', { action: 'RESCHEDULE_APPOINTMENT',
      request_id: 'move-original-scope', appointment_id, authorization, slot_id: replacement.slot_id,
    }).expect(200)).body;
    expect((await h.execute(plan).expect(200)).body).toMatchObject({ status: 'rescheduled', appointment_id });
    expect(h.calendar.events.size).toBe(1);
  });

  it('keeps staff fallback for unknown numbers and verifies existing customers to create a booking when required', async () => {
    const h = await fixture('bicycle', { private: true, communications: { verification_required: 'true' } });
    expect((await h.search()).body.status).toBe('verification_required');
    const unknown = (await h.start()).body;
    expect(unknown.status).toBe('verification_started');
    expect((await h.send('access_appointments', { include_appointments: false, challenge_id: unknown.challenge_id })).body.status).toBe('invalid_verification');
    expect(h.sender.sendSms).not.toHaveBeenCalled();
    await h.db.prisma.customer.create({ data: { businessId: h.id, name: 'Existing customer', phoneNumber: phone } });
    h.clock.time = new Date(+h.clock.time + 61000);
    const authorization = await h.verify();
    const slots = (await h.search({ authorization })).body.available_slots;
    expect((await h.prepare(slots[0].slot_id, { authorization, customer_phone: otherPhone })).body.status).toBe('verification_required');
    const prepared = (await h.prepare(slots[0].slot_id, { authorization })).body;
    expect((await h.execute(prepared)).body.status).toBe('confirmed');
  });
  it('preserves the original appointment on conflict, reconciles a move and a lost cancellation, and invalidates revision-bound notices', async () => {
    const h = await fixture('bicycle', { private: true });
    const original = await h.book(), another = await h.book(2);
    const authorization = await h.verify(), appointment_id = original.appointment_id;
    expect((await h.send('access_appointments', { authorization })).body.appointments).toHaveLength(2);
    const fetch = () => h.db.prisma.appointment.findUniqueOrThrow({ where: { id: appointment_id } });
    const before = await fetch();
    const replacement = (await h.search({ authorization, appointment_id, date: '2026-10-19' })).body.available_slots[0];
    const prep = async (action: string, slot?: string) => (await h.send('prepare_action', { action, request_id: randomUUID(), authorization, appointment_id, slot_id: slot })).body;
    const refused = await prep('RESCHEDULE_APPOINTMENT', replacement.slot_id);
    h.calendar.busyIntervals.push({ start: new Date(replacement.start), end: new Date(replacement.end) });
    expect((await h.execute(refused)).body.status).toBe('booking_conflict');
    expect((await fetch()).startTime).toEqual(before.startTime);
    h.calendar.busyIntervals = [];
    const notice = await h.db.prisma.smsNotification.create({ data: { appointmentId: appointment_id, businessId: h.id, eventKey: 'reminder-1', recipient: phone, body: 'synthetic' } });
    const move = h.calendar.move.bind(h.calendar), moveSpy = vi.spyOn(h.calendar, 'move').mockImplementationOnce(async (...args) => {
      await move(...args);
      throw Error('timeout');
    });
    const proposed = await prep('RESCHEDULE_APPOINTMENT', replacement.slot_id);
    expect((await h.send('commit_action', { action_token: proposed.action_token }, affirmative('Does that time work?'))).body.status)
      .toBe('confirmation_required');
    expect(moveSpy).not.toHaveBeenCalled();
    expect((await h.send('commit_action', { action_token: proposed.action_token }, affirmative(proposed.question, 'Yeah.'))).body.status)
      .toBe('uncertain_outcome');
    const changed = (await h.send('get_action_status', { action_token: proposed.action_token }, [], h.id, h.otherApp)).body;
    expect(changed).toMatchObject({ status: 'rescheduled', revision: 2 });
    expect((await h.execute(proposed)).body).toEqual(changed);
    expect(moveSpy).toHaveBeenCalledTimes(1);
    expect(h.calendar.events.get(before.googleCalendarEventId)?.start.toISOString()).toBe(new Date(replacement.start).toISOString());
    expect(h.calendar.events.size).toBe(2);
    expect((await h.db.prisma.smsNotification.findUniqueOrThrow({ where: { id: notice.id } })).state).toBe('INVALIDATED');
    expect((await fetch()).startTime.toISOString()).toBe(new Date(replacement.start).toISOString());
    expect((await prep('RESCHEDULE_APPOINTMENT', replacement.slot_id)).status).toBe('stale_slot');
    const cancel = await prep('CANCEL_APPOINTMENT');
    const remove = h.calendar.cancel.bind(h.calendar), deleteSpy = vi.spyOn(h.calendar, 'cancel').mockImplementationOnce(async (...args) => {
      await remove(...args);
      throw Error('timeout');
    });
    expect((await h.send('commit_action', { action_token: cancel.action_token }, [{ role: 'user', content: 'Okay' }])).body.status)
      .toBe('confirmation_required');
    expect(deleteSpy).not.toHaveBeenCalled();
    const results = await Promise.all([h.execute(cancel), h.execute(cancel, h.id, h.otherApp)]);
    expect(results.map(r => r.body.status).sort()).toEqual(['cancelled', 'uncertain_outcome']);
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(h.calendar.events.has(before.googleCalendarEventId)).toBe(false);
    expect(h.calendar.events.size).toBe(1);
    expect(await fetch()).toMatchObject({ status: 'CANCELLED', revision: 3 });
    const changes = await h.db.prisma.appointmentChange.findMany({ where: { appointmentId: appointment_id }, orderBy: { revision: 'asc' } });
    expect(changes.map(c => c.notificationIntent)).toEqual(['appointment_booked', 'appointment_rescheduled', 'appointment_cancelled']);
    expect((await h.send('access_appointments', { authorization })).body.appointments[0].appointment_id).toBe(another.appointment_id);
  });
  it('releases both consented texts for two separate bookings after the owning call ends', async () => {
    const h = await fixture('bicycle', { communications: { sms_updates_enabled: 'true' } });
    for (let i = 0; i < 2; i++) {
      const p = (await h.prepare((await h.search()).body.available_slots[0].slot_id)).body;
      expect((await h.execute(p, h.id, h.app, ['appointment_updates'])).body.status).toBe('confirmed');
    }
    const worker = h.repository();
    expect(await worker.claimNext()).toBeNull();
    await h.store.recordWebhook({ businessId: h.id, callId: h.id, event: 'call_ended', rank: 2, status: 'ended' });
    const first = await worker.claimNext(), second = await worker.claimNext();
    expect(first?.recipient).toBe(phone);
    expect(second?.recipient).toBe(phone);
    expect(first?.id).not.toBe(second?.id);
    expect(await worker.claimNext()).toBeNull();
  });
  it('persists reminders and invalidates each old revision through move and cancellation', async () => {
    const h = await fixture('bicycle', { private: true, communications: { sms_updates_enabled: 'true', reminders_enabled: 'true' } });
    const slot = (await h.search()).body.available_slots[0];
    const p = (await h.prepare(slot.slot_id).expect(200)).body;
    const { appointment_id } = (await h.execute(p, h.id, h.app, ['appointment_updates', 'reminders'])).body;
    const notices = () => h.db.prisma.smsNotification.findMany({ where: { appointmentId: appointment_id }, orderBy: { appointmentRevision: 'asc' } });
    const first = (await notices()).find(n => n.eventKey === 'appointment-reminder')!;
    expect(first.state).toBe('SCHEDULED');
    expect(+first.availableAt).toBe(+new Date(slot.start) - 86_400_000);
    const authorization = await h.verify();
    const secondSlot = (await h.search({ authorization, appointment_id, date: '2026-10-19' })).body.available_slots[0];
    const move = (await h.send('prepare_action', { action: 'RESCHEDULE_APPOINTMENT', request_id: 'move-sms', authorization,
      appointment_id, slot_id: secondSlot.slot_id }).expect(200)).body;
    expect((await h.execute(move)).body.status).toBe('rescheduled');
    expect(await notices()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first.id, state: 'INVALIDATED' }),
      expect.objectContaining({ eventKey: 'appointment-reminder', appointmentRevision: 2, state: 'SCHEDULED',
        availableAt: new Date(+new Date(secondSlot.start) - 86_400_000) }),
      expect.objectContaining({ eventKey: 'appointment-rescheduled', appointmentRevision: 2, state: 'PENDING' }),
    ]));
    const cancel = (await h.send('prepare_action', { action: 'CANCEL_APPOINTMENT', request_id: 'cancel-sms', authorization, appointment_id }).expect(200)).body;
    expect((await h.execute(cancel)).body.status).toBe('cancelled');
    expect((await notices()).filter(n => n.state !== 'INVALIDATED')).toEqual([
      expect.objectContaining({ eventKey: 'appointment-cancelled', appointmentRevision: 3, state: 'PENDING' }),
    ]);
    h.sender.sendSms.mockClear();
    h.clock.time = new Date(+h.clock.time + 600_001);
    await h.worker().run();
    expect(h.sender.sendSms).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: expect.stringContaining('was cancelled') }));
  });

  it('skips short-notice reminders and tracks callback delivery after one submission across workers', async () => {
    const h = await fixture('bicycle', { communications: { sms_updates_enabled: 'true', reminders_enabled: 'true' } });
    h.clock.time = new Date('2026-10-12T15:00:00Z');
    const p = (await h.prepare((await h.search()).body.available_slots[0].slot_id).expect(200)).body;
    expect(p.sms_questions.map((q: { purpose: string }) => q.purpose)).toEqual(['appointment_updates']);
    await h.execute(p, h.id, h.app, ['appointment_updates']).expect(200);
    await h.worker().run();
    expect(h.sender.sendSms).not.toHaveBeenCalled();
    h.clock.time = new Date(+h.clock.time + 600_001);
    await Promise.all([h.worker().run(), h.worker(databases()[1]).run()]);
    expect(h.sender.sendSms).toHaveBeenCalledTimes(1);
    const row = await h.db.prisma.smsNotification.findFirstOrThrow({ where: { businessId: h.id } });
    expect(row.state).toBe('ACCEPTED');
    const status = '/api/webhooks/twilio/status?submission=' + row.submissionId;
    const payload = { MessageSid: row.twilioSid!, MessageStatus: 'delivered' };
    await h.twilioPost(status, payload, false).expect(401);
    await h.twilioPost(status, payload).expect(200);
    await h.twilioPost(status, payload).expect(200);
    await h.twilioPost(status, { ...payload, MessageStatus: 'sent' }).expect(200);
    expect((await h.db.prisma.smsNotification.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('DELIVERED');
    expect(await h.db.prisma.smsProviderEvent.count({ where: { notificationId: row.id } })).toBe(2);
  });

  it('handles signed STOP and START across tenants and requires fresh consent', async () => {
    const a = await fixture('painting', { communications: { sms_updates_enabled: 'true', reminders_enabled: 'true' } });
    const b = await fixture('bicycle', { communications: { sms_updates_enabled: 'true' } });
    for (const h of [a, b]) {
      const p = (await h.prepare((await h.search()).body.available_slots[0].slot_id)).body;
      await h.execute(p, h.id, h.app, ['appointment_updates', 'reminders']).expect(200);
    }
    const inbound = '/api/webhooks/twilio/inbound';
    const stop = { MessageSid: 'SM' + 'a'.repeat(32), Body: 'STOP', From: phone, To: platformSender };
    const start = { ...stop, MessageSid: 'SM' + 'b'.repeat(32), OptOutType: 'START', Body: 'START' };
    a.providerMessages.set(stop.MessageSid, { sid: stop.MessageSid, status: 'received', from: phone, to: platformSender, dateCreated: a.clock.time });
    await a.twilioPost(inbound, stop, false).expect(401);
    await a.twilioPost(inbound, stop).expect(200);
    await a.twilioPost(inbound, stop).expect(200);
    const rows = await a.db.prisma.smsNotification.findMany();
    expect(new Set(rows.map(row => row.businessId))).toEqual(new Set([a.id, b.id]));
    expect(rows.every(row => row.state === 'SUPPRESSED')).toBe(true);
    const suppressed = (await b.prepare((await b.search()).body.available_slots[0].slot_id)).body;
    expect(suppressed.sms_questions).toBeUndefined();
    a.clock.time = b.clock.time = new Date(+a.clock.time + 120_000);
    a.providerMessages.set(start.MessageSid, { sid: start.MessageSid, status: 'received', from: phone, to: platformSender, dateCreated: a.clock.time });
    await a.twilioPost(inbound, start).expect(200);
    await a.twilioPost(inbound, stop).expect(200);
    const fresh = (await b.prepare((await b.search()).body.available_slots[0].slot_id)).body;
    expect(fresh.sms_questions).toEqual([expect.objectContaining({ purpose: 'appointment_updates' })]);
    await b.execute(fresh).expect(200);
    b.clock.time = new Date(+b.clock.time + 600_001);
    await b.worker().run();
    expect(b.sender.sendSms).not.toHaveBeenCalled();
  });

  it('records signed voice withdrawal only for the authorized tenant and purpose', async () => {
    const a = await fixture('painting', { communications: { sms_updates_enabled: 'true', reminders_enabled: 'true' } });
    const b = await fixture('bicycle', { communications: { sms_updates_enabled: 'true' } });
    for (const h of [a, b]) {
      const p = (await h.prepare((await h.search()).body.available_slots[0].slot_id)).body;
      await h.execute(p, h.id, h.app, ['appointment_updates', 'reminders']).expect(200);
    }
    const args = { purpose: 'appointment_updates' };
    const p = (await a.send('record_sms_opt_out', args).expect(200)).body;
    expect(p.status).toBe('confirmation_required');
    for (let i = 0; i < 2; i++) {
      expect((await a.send('record_sms_opt_out', args, affirmative(p.question)).expect(200)).body.status).toBe('opted_out');
    }
    const rows = await a.db.prisma.smsNotification.findMany({ select: { businessId: true, eventKey: true, state: true } });
    expect(rows).toEqual(expect.arrayContaining([
      { businessId: a.id, eventKey: 'booking-confirmation', state: 'SUPPRESSED' },
      { businessId: a.id, eventKey: 'appointment-reminder', state: 'SCHEDULED' },
      { businessId: b.id, eventKey: 'booking-confirmation', state: 'PENDING' },
    ]));
    expect(await a.db.prisma.smsConsent.count({ where: { businessId: a.id, granted: false } })).toBe(1);
  });

  it('records unknown submission outcomes through worker restart and reconciles an exact signed callback', async () => {
    const h = await fixture('bicycle', { communications: { sms_updates_enabled: 'true' } });
    const p = (await h.prepare((await h.search()).body.available_slots[0].slot_id)).body;
    await h.execute(p, h.id, h.app, ['appointment_updates']).expect(200);
    h.clock.time = new Date(+h.clock.time + 600_001);
    h.sender.sendSms.mockRejectedValueOnce(new Error('timeout after submission'));
    await h.worker().run();
    await h.worker(databases()[1]).run();
    expect(h.sender.sendSms).toHaveBeenCalledTimes(1);
    const row = await h.db.prisma.smsNotification.findFirstOrThrow({ where: { businessId: h.id } });
    expect(row.state).toBe('UNKNOWN');
    await h.twilioPost('/api/webhooks/twilio/status?submission=' + row.submissionId, {
      MessageSid: 'SM' + 'c'.repeat(32), MessageStatus: 'undelivered', ErrorCode: '30003',
    }).expect(200);
    expect((await h.db.prisma.smsNotification.findUniqueOrThrow({ where: { id: row.id } })).state).toBe('UNDELIVERED');
  });

  it('recovers claims before dispatch and retries only confirmed rate-limit rejections', async () => {
    const h = await fixture('bicycle', { communications: { sms_updates_enabled: 'true' } });
    const p = (await h.prepare((await h.search()).body.available_slots[0].slot_id)).body;
    await h.execute(p, h.id, h.app, ['appointment_updates']).expect(200);
    h.clock.time = new Date(+h.clock.time + 600_001);
    const claim = await h.repository().claimNext();
    expect(claim).not.toBeNull();
    const read = () => h.db.prisma.smsNotification.findUniqueOrThrow({ where: { id: claim!.id } });
    expect(await read()).toMatchObject({ state: 'CLAIMED', dispatchStartedAt: null });
    h.clock.time = new Date(+h.clock.time + 60_001);
    h.sender.sendSms.mockRejectedValueOnce({ status: 429, code: 20429 });
    await h.worker(databases()[1]).run();
    expect(await read()).toMatchObject({ state: 'PENDING', attempts: 1, dispatchStartedAt: null });
    await h.worker().run();
    expect(h.sender.sendSms).toHaveBeenCalledTimes(1);
    h.clock.time = new Date(+h.clock.time + 60_001);
    await h.worker().run();
    expect(await read()).toMatchObject({ state: 'ACCEPTED', attempts: 2 });
  });

  it('prepares and deduplicates leads and staff requests, and exposes the operator workflow', async () => {
    const h = await fixture('bicycle', { communications: { lead_capture_enabled: 'true', staff_followup_enabled: 'true',
      staff_sms_destinations: otherPhone, staff_term: 'service team' } });
    const details = { customer_name: 'Fixture caller', customer_phone: phone, service_ids: h.serviceIds, problem_description: 'Please call about the repair.' };
    const prepareLead = (request_id: string) => h.send('prepare_action', { ...details, action: 'CREATE_LEAD', request_id, urgency: 'urgent' });
    const alternate = await h.send('prepare_action', { ...details, customer_phone: otherPhone, action: 'CREATE_LEAD', request_id: 'alternate' });
    expect(alternate.body.status).toBe('verification_required');
    const lead = (await prepareLead('lead-1').expect(200)).body;
    expect((await h.send('commit_action', { action_token: lead.action_token }).expect(200)).body.status).toBe('confirmation_required');
    const interruption: Turns = affirmative('May I record the following request', 'Hold on.');
    const leadArgs = { action_token: lead.action_token };
    expect((await h.send('commit_action', leadArgs, interruption).expect(200)).body)
      .toMatchObject({ status: 'confirmation_required', action_token: lead.action_token });
    expect(await h.db.prisma.lead.count({ where: { businessId: h.id } })).toBe(0);
    const leadConfirmation = [...interruption, ...affirmative(lead.question, 'Sure.')];
    const [first, repeat] = await Promise.all([
      h.send('commit_action', leadArgs, leadConfirmation), h.send('commit_action', leadArgs, leadConfirmation, h.id, h.otherApp),
    ]);
    expect(first.body).toMatchObject({ status: 'lead_recorded' });
    expect(repeat.body).toEqual(first.body);
    const again = (await prepareLead('lead-2').expect(200)).body;
    expect((await h.execute(again)).body).toEqual(first.body);
    expect(await h.db.prisma.lead.count({ where: { businessId: h.id } })).toBe(1);
    const booking = await h.book();
    const second = await fixture('painting', { communications: { staff_followup_enabled: 'true', staff_sms_destinations: '+15195550128' } });
    expect((await second.send('prepare_action', { action: 'REQUEST_STAFF_FOLLOWUP', request_id: 'cross',
      appointment_id: booking.appointment_id, reason: 'appointment_assistance', problem_description: 'Review this visit.' })).body.status)
      .toBe('policy_restriction');
    const proposal = (await h.send('prepare_action', { ...details, action: 'REQUEST_STAFF_FOLLOWUP', request_id: 'staff-1',
      reason: 'complaint', appointment_id: booking.appointment_id, lead_id: first.body.lead_id }).expect(200)).body;
    const followup = (await h.execute(proposal).expect(200)).body;
    expect(followup).toMatchObject({ status: 'followup_recorded', followup_status: 'pending', notification_status: 'queued' });
    expect((await h.execute(proposal)).body.followup_id).toBe(followup.followup_id);
    h.sender.sendSms.mockRejectedValueOnce({ status: 400, code: 21211 });
    await h.worker().run();
    const outcome = (await h.send('get_action_status', { action_token: proposal.action_token })).body;
    expect(outcome.notification_outcomes).toEqual([expect.objectContaining({ state: 'FAILED' })]);
    expect(outcome.followup_status).toBe('pending');
    expect(h.sender.sendSms).toHaveBeenCalledWith(expect.objectContaining({ to: otherPhone }));
    const path = '/api/operator/follow-ups/' + followup.followup_id;
    await request(h.app).get(path).set('x-api-key', h.id).query({ business_id: h.id }).expect(401);
    await request(h.app).get(path).set('x-operator-key', h.env.OPERATOR_API_KEY).query({ business_id: second.id }).expect(404);
    await request(h.app).patch(path).set('x-operator-key', h.env.OPERATOR_API_KEY)
      .send({ business_id: h.id, status: 'ACKNOWLEDGED' }).expect(200);
    expect((await h.send('get_action_status', { action_token: proposal.action_token })).body.followup_status).toBe('acknowledged');
    await h.publish('v2', h.version);
    expect((await h.send('get_action_status', { action_token: lead.action_token })).body).toEqual(first.body);
  });

  it('confirms and corrects solicitation, prioritizes safety, and keeps unverified transfer disabled', async () => {
    const a = await fixture('painting', { communications: { marketing_redirection_enabled: 'true', marketing_email: 'vendors@painting.example',
      transfer_enabled: 'true', transfer_phone: otherPhone, staff_followup_enabled: 'true' } });
    const b = await fixture('bicycle', { communications: { marketing_redirection_enabled: 'true', marketing_email: 'vendors@cycles.example' } });
    for (const [h, email] of [[a, 'vendors@painting.example'], [b, 'vendors@cycles.example']] as const) {
      const supplier = (await h.send('handle_call_policy', { request_id: 'supplier', intents: ['supplier_or_partner'] })).body;
      expect(supplier.status).toBe('classified');
      const input = { request_id: 'marketing', intents: ['unsolicited_marketing'] };
      const draft = (await h.send('handle_call_policy', input)).body;
      expect(draft.status).toBe('classification_needs_confirmation');
      const slots = (await h.search().expect(200)).body.available_slots;
      const proposal = { request_id: 'ordinary-visit', routine_intents: ['appointment'] };
      const prepared = await h.prepare(slots[0].slot_id, proposal).expect(200);
      expect((await h.prepare(slots[0].slot_id, proposal).expect(200)).body.action_token).toBe(prepared.body.action_token);
      expect(await h.db.prisma.callClassification.count({ where: { businessId: h.id, requestId: { startsWith: 'routine:' } } })).toBe(1);
      expect((await h.send('handle_call_policy', input, affirmative(draft.question))).body)
        .toMatchObject({ status: 'marketing_redirect', marketing_email: email });
      await h.search().expect(409);
      await h.prepare(slots[0].slot_id, { ...proposal, request_id: 'blocked-visit' }).expect(409);
      const correction = { request_id: 'property-manager', intents: ['new_service_inquiry', 'human_assistance'] };
      const pending = (await h.send('handle_call_policy', correction)).body;
      expect(pending.status).toBe('classification_needs_confirmation');
      expect((await h.send('handle_call_policy', correction, affirmative(pending.question))).body.status).toBe('transfer_unavailable');
      await h.search().expect(200);
      await h.send('get_business_information', { fact: 'human_transfer' }).expect(400);
      expect((await h.send('handle_call_policy', { request_id: 'danger', intents: ['safety_concern', 'complaint'] })).body.safety_guidance)
        .toContain('emergency services');
    }
    expect((await b.send('prepare_action', { action: 'REQUEST_STAFF_FOLLOWUP', request_id: 'disabled', reason: 'complaint',
      problem_description: 'Needs review' })).body).toMatchObject({ status: 'policy_restriction', reason: 'capability_unavailable' });
    const queued = (await a.send('prepare_action', { action: 'REQUEST_STAFF_FOLLOWUP', request_id: 'operator-queue', reason: 'complaint',
      problem_description: 'Needs review' })).body;
    expect((await a.execute(queued)).body.notification_status).toBe('queue_only');
  });

  it('rechecks an attested transfer against current hours, publication and marketing intent', async () => {
    const h = await fixture('painting', { communications: { transfer_enabled: 'true', transfer_phone: otherPhone, staff_followup_enabled: 'true' } });
    const startup = () => h.send('get_business_information');
    const route = (request_id = 'human') => h.send('handle_call_policy', { request_id, intents: ['human_assistance'] });
    const active = await h.db.prisma.business.findUniqueOrThrow({ where: { id: h.id } });
    await request(h.app).put('/api/operator/businesses/' + h.id + '/transfer-approval').set('x-operator-key', h.env.OPERATOR_API_KEY)
      .send({ agentId: 'agent-' + h.id, destination: otherPhone, publicationRevision: active.publicationRevision, stagingTestPassed: true }).expect(204);
    expect((await route()).body.status).toBe('transfer_unavailable');
    h.clock.time = new Date('2026-10-12T15:00:00Z');
    expect((await route()).body).toEqual({ status: 'transfer_available', destination: otherPhone });
    const input = { request_id: 'marketing-no-email', intents: ['unsolicited_marketing', 'human_assistance'] };
    const p = (await h.send('handle_call_policy', input)).body;
    expect((await h.send('handle_call_policy', input, affirmative(p.question))).body.status).toBe('marketing_decline');
    expect((await route('human-after-marketing')).body.status).toBe('marketing_decline');
    await h.publish('v2', h.version);
    expect((await startup()).body.capabilities.transfer).toBe(false);
  });
  it('recovers a database failure after calendar insertion, rejects changed external events and preserves the reservation', async () => {
    const h = await fixture('bicycle', { private: true });
    const p = (await h.prepare((await h.search()).body.available_slots[0].slot_id)).body;
    vi.spyOn(h.store, 'confirm').mockRejectedValueOnce(Error('interrupted commit'));
    expect((await h.execute(p)).body.status).toBe('uncertain_outcome');
    const booked = (await h.send('get_action_status', { action_token: p.action_token }, [], h.id, h.otherApp)).body;
    expect(booked.status).toBe('confirmed');
    expect(h.calendar.inserts).toBe(1);
    const authorization = await h.verify(), appointment_id = booked.appointment_id;
    const cancel = (await h.send('prepare_action', { action: 'CANCEL_APPOINTMENT', request_id: 'cancel', authorization, appointment_id })).body;
    const event = [...h.calendar.events.values()][0]!;
    h.calendar.events.set(event.id, { ...event, etag: 'changed-elsewhere' });
    expect((await h.execute(cancel)).body.status).toBe('staff_review_required');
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
    expect((await h.execute(cancel)).body.status).toBe('cancelled');
    expect(del).not.toHaveBeenCalled();
    expect((await h.execute(cancel)).body.revision).toBe(2);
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
    const results = await Promise.all([h.execute(move), h.execute(cancel, other, h.otherApp)]);
    expect(results.filter(r => ['rescheduled', 'cancelled'].includes(r.body.status))).toHaveLength(1);
    expect((await h.db.prisma.appointment.findUniqueOrThrow({ where: { id: appointment_id } })).revision).toBe(2);
  });
}
