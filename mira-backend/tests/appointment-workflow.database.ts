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
import { recipientResource } from '../src/modules/notifications/notification.repository.js';
import { FakeCalendar, now, signedTool, testEnv } from './helpers.js';
import { fixtureRows, makeWorkbook } from './fixtures/configuration.js';
import type { CallContext } from '../src/types/domain.js';
import { appointmentVerificationPath } from '../src/modules/appointments/verification.js';
import type { Outcome } from '../src/modules/appointments/workflow.schema.js';
import { CalendarWriteError } from '../src/integrations/google-calendar/calendar.errors.js';

type Db = ReturnType<typeof createDatabase>;
type Turns = NonNullable<CallContext['turns']>;
type SignedTurns = (Turns[number] & {
  metadata?: { interrupted?: boolean; is_backchannel?: boolean };
  words?: { start?: number; end?: number }[];
})[];
const phone = '+15195550123', otherPhone = '+15195550124';
const platformSender = '+15195550133';
const affirmative = (question: string, answer = 'Yes'): Turns => [{ role: 'agent', content: question }, { role: 'user', content: answer }];

export function appointmentWorkflowTests(databases: () => [Db, Db], tenant: (id: string) => Promise<unknown>, databaseUrl: () => string) {
  let inboundSequence = 0;
  async function fixture(industry: 'painting' | 'bicycle' = 'bicycle', options: {
    private?: boolean, changes?: boolean, extraType?: boolean, estimate?: boolean, area?: boolean, conflict?: boolean, verificationRequired?: boolean,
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
      ...testEnv(), DATABASE_URL: databaseUrl(),
      SMS_ENABLED: true,
      ...(options.private ? { TWILIO_PHONE_NUMBER: platformSender, TWILIO_ACCOUNT_SID: 'AC' + '1'.repeat(32),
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
      twilioSms: sender,
    });
    const app = launch(db), otherApp = launch(peer);
    const inbound = '+1519555' + String(2000 + ++inboundSequence);
    await db.prisma.businessPhoneNumber.create({ data: { businessId: id, number: inbound } });
    const send = (tool: string, args: object = {}, turns?: SignedTurns, call = id, server = app) =>
      signedTool(server, tool, args, { key: id, call: { agent_id: 'agent-' + id, call_id: call, transcript_object: turns,
        call_type: 'phone_call', direction: 'inbound', from_number: phone, to_number: inbound } });
    await db.prisma.businessApiKey.create({ data: { businessId: id, kind: 'tools', label: 'test', secretHash: secretHash(id) } });
    await db.prisma.googleCalendarConnection.update({ where: { businessId: id }, data: { status: 'CONNECTED', googleSubject: id, selectedCalendarId: 'calendar-' + id } });
    const config = new ConfigurationService(db.prisma, new PostgresBookingLock(db.lockPool, 5000), 'sandbox');
    const publish = async (label: string, previous: string | null = null) => {
      const rows = fixtureRows(industry, label);
      rows['Business Info'] = rows['Business Info']!.filter(([key]) => !['knowledge_version', 'lead_capture_enabled', 'verification_required'].includes(key ?? ''));
      rows['Business Info']!.push(['lead_capture_enabled', 'true']);
      if (options.verificationRequired) rows['Business Info']!.push(['verification_required', 'true']);
      if (options.area) {
        rows['Business Info']!.push(['service_area_check_enabled', 'true']);
        if (options.conflict) {
          rows['Service Areas']!.push(['REGION', 'CA', 'ON', '', 'N1R', 'true', 'S001'],
            ['CITY', 'CA', '', 'Cambridge', 'N1R', 'false', 'S001']);
        } else rows['Service Areas']!.push(['GROUND', 'CA', 'ON', 'Cambridge', 'N1R', 'true', 'S001']);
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
    const startup = await send('get_business_information').expect(200);
    const serviceIds: string[] = startup.body.services.map((service: { service_id: string }) => service.service_id);
    const search = (args: object = {}, call = id) => send('check_availability', {
      service_ids: serviceIds,
      appointment_type_id: 'VISIT',
      ...(industry === 'painting' ? { location: { address: '1 Example St', country: 'CA', city: 'Cambridge', region: 'Ontario', postal_code: 'N1R 1A1' } } : {}),
      ...args
    }, [], call);
    const twilioPost = (path: string, input: Record<string, string>, signed = true) => {
      const form = { AccountSid: env.TWILIO_ACCOUNT_SID!, ...input };
      const signature = twilio.getExpectedTwilioSignature(env.TWILIO_AUTH_TOKEN!, env.TWILIO_WEBHOOK_ORIGIN! + path, form);
      return request(app).post(path).type('form').set('X-Twilio-Signature', signed ? signature : 'wrong').send(form);
    };
    const bookingArgs = (availability: { available_slots: { slot_id: string }[] }, index = 0, args: object = {}, customerPhone = phone) => ({
      request_id: randomUUID(), slot_id: availability.available_slots[index]!.slot_id,
      customer_name: 'Fixture caller', customer_phone: customerPhone, ...args,
    });
    const book = async (index = 0, customerPhone = phone) => {
      const availability = (await search().expect(200)).body;
      const result = (await send('create_appointment', bookingArgs(availability, index, {}, customerPhone)).expect(200)).body;
      expect(result.status).toBe('confirmed');
      return result;
    };
    let consentSequence = 0;
    const start = (number = phone, call = id, consent = ++consentSequence, server = app) => send('access_appointments', { phone: number }, [
      { role: 'user', content: `Verification request ${consent}` },
      ...affirmative('Could I text you a verification link at ' + (number === phone ? 'the number ending in 0123' : number) + '?', 'Sure'),
    ], call, server);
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
      const { body: started } = await start(number, call).expect(200);
      expect(started).toEqual({ status: 'verification_started', challenge_id: expect.any(String) });
      await confirmLink(await waitForLink(started.challenge_id)).expect(200);
      const { body } = await send('access_appointments', { challenge_id: started.challenge_id },
        [{ role: 'user', content: 'I finished verification' }], call).expect(200);
      expect(body).toMatchObject({ status: 'appointments', authorization: expect.any(String), expires_at: expect.any(String) });
      return body as Extract<Outcome, { status: 'appointments' }>;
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
      twilioPost,
      providerMessages,
      env,
      serviceIds,
      send,
      search,
      book,
      bookingArgs,
      verify,
      start,
      publish,
      version,
    };
  }

  it('requires clear consent for the exact recipient before creating a challenge or sending a text', async () => {
    const h = await fixture('bicycle', { private: true });
    await h.book();
    const sameSuffix = '+14165550123';
    await h.db.prisma.customer.create({ data: { businessId: h.id, name: 'Alternate customer', phoneNumber: sameSuffix } });
    const question = 'Could I text you a verification link at the number ending in 0123?';
    for (const turns of [
      undefined,
      affirmative(question, 'No'),
      affirmative(question, 'Yes?'),
      affirmative('Should I move the visit?', 'Yeah'),
      affirmative('Could I text a verification link to the number ending in', 'Sure'),
      [{ role: 'agent', content: question, metadata: { interrupted: true } }, { role: 'user', content: 'Yep' }] satisfies SignedTurns,
      [{ role: 'agent', content: question, words: [{ end: 12 }] }, { role: 'user', content: 'Yep', words: [{ start: 11 }] }] satisfies SignedTurns,
      affirmative(question, 'Yes, use my other number'),
      affirmative(question.replace('0123', '0124'), 'Go ahead'),
      affirmative('Could I text you a verification link at 416-555-0123?', 'Go ahead'),
    ]) {
      await h.send('access_appointments', { phone }, turns).expect(200)
        .expect(({ body }) => expect(body).toEqual({
          status: 'confirmation_required', question: 'May I send a verification text to the number ending in 0123?',
        }));
    }
    await h.send('access_appointments', { phone: sameSuffix }, affirmative(question, 'Sure')).expect(200)
      .expect(({ body }) => expect(body).toEqual({
        status: 'confirmation_required', question: 'May I send a verification text to +14165550123?',
      }));
    expect(await h.db.prisma.appointmentVerification.count({ where: { businessId: h.id } })).toBe(0);
    expect(h.sender.sendSms).not.toHaveBeenCalled();

    const { body } = await h.send('access_appointments', { phone: '(416) 555-0123' },
      affirmative('Would it be okay if I sent a verification text to +1 416 555 0123?', 'Of course')).expect(200);
    expect(body.status).toBe('verification_started');
    await h.waitForLink(body.challenge_id);
    expect(h.sender.sendSms).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to: sameSuffix }));
  });

  it('requires consent and a private, single-use SMS link, then retrieves the same call-bound authorization on retry', async () => {
    const h = await fixture('bicycle', { private: true });
    await h.book();
    const foreign = 'different-call';
    await h.send('get_business_information', {}, [], foreign);
    expect((await h.send('get_business_information')).body.capabilities.customer_verification).toBe(true);
    expect((await h.send('access_appointments', { phone })).body.status).toBe('confirmation_required');
    const publicApp = h.launch(h.db, false);
    expect((await h.send('get_business_information', {}, [], h.id, publicApp)).body.capabilities.customer_verification).toBe(false);
    expect((await h.send('access_appointments', { phone }, [], h.id, publicApp)).body.status).toBe('staff_review_required');
    await request(publicApp).get(appointmentVerificationPath).expect(404);
    expect(h.sender.sendSms).not.toHaveBeenCalled();
    const unknown = (await h.start(otherPhone)).body;
    expect(unknown.status).toBe('verification_started');
    expect(h.sender.sendSms).not.toHaveBeenCalled();
    h.clock.time = new Date(+h.clock.time + 61000);
    const [first, retry] = await Promise.all([
      h.start(phone, h.id, 10).expect(200),
      h.start(phone, h.id, 10, h.otherApp).expect(200),
    ]);
    const c = first.body;
    expect(c.status).toBe(unknown.status);
    expect(retry.body).toEqual(c);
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
    await h.send('access_appointments', {}).expect(400);
    await h.send('access_appointments', { challenge_id: randomUUID() }).expect(200)
      .expect(({ body }) => expect(body).toEqual({ status: 'invalid_verification' }));
    await h.send('access_appointments', { challenge_id: c.challenge_id },
      [{ role: 'user', content: 'I finished verification' }]).expect(200)
      .expect(({ body }) => expect(body).toEqual({ status: 'invalid_verification' }));
    const wrong = new URL(link);
    wrong.hash = c.challenge_id + '.' + 'A'.repeat(43);
    await h.confirmLink(wrong).expect(400);
    const confirmations = await Promise.all([h.confirmLink(link), h.confirmLink(link, h.otherApp)]);
    expect(confirmations.map(response => response.status).sort()).toEqual([200, 400]);
    expect(confirmations.find(response => response.status === 200)?.body).toEqual({ verified: true });
    expect((await h.send('access_appointments', { challenge_id: c.challenge_id }, [], foreign)).body.status).toBe('invalid_verification');
    const grant = (await h.send('access_appointments', { challenge_id: c.challenge_id })).body;
    expect(grant.status).toBe('appointments');
    expect((await h.send('access_appointments', { challenge_id: c.challenge_id })).body).toEqual(grant);
    expect((await h.send('access_appointments', { authorization: grant.authorization }, [], foreign)).body.status).toBe('verification_required');
    const otherTenant = await fixture('bicycle', { private: true });
    await otherTenant.send('access_appointments', { challenge_id: c.challenge_id }).expect(200)
      .expect(({ body }) => expect(body).toEqual({ status: 'invalid_verification' }));
    await otherTenant.send('access_appointments', { authorization: grant.authorization }).expect(200)
      .expect(({ body }) => expect(body).toEqual({ status: 'verification_required' }));
    expect(h.logs.join('')).not.toContain(token);
    expect(h.logs.join('')).not.toContain(phone);
    expect(await h.db.prisma.smsNotification.findFirst({ where: { businessId: h.id } }))
      .toMatchObject({ eventKey: 'appointment-verification', body: '', state: 'ACCEPTED' });
    h.clock.time = new Date(+h.clock.time + 600001);
    expect((await h.send('access_appointments', { challenge_id: c.challenge_id })).body.status).toBe('invalid_verification');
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
    expect((await h.send('access_appointments', { challenge_id: pending.challenge_id })).body.status).toBe('invalid_verification');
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
    expect((await h.send('access_appointments', { challenge_id: failed.challenge_id })).body.status).toBe('invalid_verification');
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
    expect((await h.send('access_appointments', { challenge_id: challenge.challenge_id }).expect(200)).body.status).toBe('invalid_verification');
  });
  it('records verification delivery once and applies signed STOP and START before future verification sends', async () => {
    const h = await fixture('bicycle', { private: true });
    await h.book();
    const challenge = (await h.start().expect(200)).body;
    await h.waitForLink(challenge.challenge_id);
    const receipt = await h.db.prisma.smsNotification.findFirstOrThrow({ where: { submissionId: challenge.challenge_id } });
    const statusPath = '/api/webhooks/twilio/status?submission=' + challenge.challenge_id;
    const delivered = { MessageSid: receipt.twilioSid!, MessageStatus: 'delivered' };
    await h.twilioPost(statusPath, delivered, false).expect(401);
    await h.twilioPost(statusPath, delivered).expect(200);
    await h.twilioPost(statusPath, delivered).expect(200);
    expect(await h.db.prisma.smsProviderEvent.count()).toBe(1);
    expect((await h.db.prisma.smsNotification.findUniqueOrThrow({ where: { id: receipt.id } })).state).toBe('DELIVERED');
    const inbound = '/api/webhooks/twilio/inbound';
    const stop = 'SM' + '2'.repeat(32);
    h.providerMessages.set(stop, { sid: stop, status: 'received', from: phone, to: platformSender, dateCreated: h.clock.time });
    await h.twilioPost(inbound, { MessageSid: stop, From: phone, To: platformSender, Body: 'STOP' }).expect(200);
    h.clock.time = new Date(+h.clock.time + 61000);
    const suppressed = (await h.start().expect(200)).body;
    const verificationLock = new PostgresBookingLock(h.db.lockPool, 5000);
    await verificationLock.withLock(recipientResource(platformSender, phone), async () => {
      expect(h.sender.sendSms).toHaveBeenCalledTimes(1);
    });
    await h.send('access_appointments', { challenge_id: suppressed.challenge_id }).expect(200)
      .expect(({ body }) => expect(body.status).toBe('invalid_verification'));
    const start = 'SM' + '3'.repeat(32);
    h.providerMessages.set(start, { sid: start, status: 'received', from: phone, to: platformSender, dateCreated: h.clock.time });
    await h.twilioPost(inbound, { MessageSid: start, From: phone, To: platformSender, Body: 'START' }).expect(200);
    h.clock.time = new Date(+h.clock.time + 61000);
    const next = (await h.start().expect(200)).body;
    await h.waitForLink(next.challenge_id);
    expect(h.sender.sendSms).toHaveBeenCalledTimes(2);
  });

  it('uses a single estimate with the same normalized scope and location for an estimate-required booking', async () => {
    const h = await fixture('painting', { area: true, estimate: true });
    const location = { country: 'CA', region: 'Ontario', city: 'Cambridge', postal_code: 'N1R 1A1' };
    const quote = await h.send('calculate_estimate', { service_query: 'walls', estimate_request_id: 'quote-1', location,
      inputs: [{ fields: [{ field_id: 'quantity', value: '20', unit: 'sq_ft_wall' }] }] }).expect(200);
    expect(quote.body.status).toBe('estimated');
    const search = (await h.search({ service_ids: quote.body.service_ids,
      location: { ...location, region: 'ON', address: '1 Example St' } }).expect(200)).body;
    expect(search).toMatchObject({ status: 'available', estimate_required: true });
    await h.send('create_appointment', h.bookingArgs(search, 0, { estimate_id: quote.body.estimate_id })).expect(200)
      .expect(({ body }) => expect(body.status).toBe('confirmed'));
  });

  it('enforces published new-booking verification and binds the booking phone to the verified customer', async () => {
    const h = await fixture('bicycle', { private: true, verificationRequired: true });
    await h.db.prisma.customer.create({ data: { businessId: h.id, name: 'Fixture caller', phoneNumber: phone } });
    await h.search().expect(200).expect(({ body }) => expect(body.status).toBe('verification_required'));
    const { authorization } = await h.verify();
    const availability = (await h.search({ authorization }).expect(200)).body;
    await h.send('create_appointment', h.bookingArgs(availability)).expect(200)
      .expect(({ body }) => expect(body.status).toBe('verification_required'));
    await h.send('create_appointment', h.bookingArgs(availability, 0, { authorization }, otherPhone)).expect(200)
      .expect(({ body }) => expect(body.status).toBe('verification_required'));
    await h.send('create_appointment', h.bookingArgs(availability, 0, { authorization })).expect(200)
      .expect(({ body }) => expect(body.status).toBe('confirmed'));
  });

  it('distinguishes an overlapping coverage conflict from missing and unsupported locations', async () => {
    const h = await fixture('painting', { area: true, conflict: true });
    const scope = { service_query: 'walls', location: { country: 'CA', region: 'ON', city: 'Cambridge', postal_code: 'N1R 1A1' } };
    await h.send('get_business_information', scope).expect(200)
      .expect(({ body }) => expect(body.coverage.status).toBe('conflict'));
    await h.send('calculate_estimate', { ...scope, estimate_request_id: 'conflicted' }).expect(200)
      .expect(({ body }) => expect(body.status).toBe('coverage_conflict'));
    await h.send('check_availability', { ...scope, location: { ...scope.location, address: '1 Example St' } }).expect(200)
      .expect(({ body }) => expect(body.status).toBe('coverage_conflict'));
    const { location: _location, ...query } = scope;
    await h.send('calculate_estimate', { ...query, estimate_request_id: 'missing' }).expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ status: 'missing_location', missing_fields: ['country'] }));
    await h.send('calculate_estimate', { ...scope, location: { ...scope.location, postal_code: 'X0A 0A1' }, estimate_request_id: 'outside' })
      .expect(200).expect(({ body }) => expect(body.status).toBe('unsupported_location'));
  });

  it('books directly after the caller selects an offered time, preserving tenant, call and slot isolation', async () => {
    const [first, second] = await Promise.all([fixture('painting'), fixture('bicycle')]);
    const busy = vi.spyOn(first.calendar, 'busy');
    const availability = (await first.search({ date: '2026-10-12', preferred_time: '14:00' }).expect(200)).body;
    expect(busy).toHaveBeenCalledOnce();
    expect(availability).toMatchObject({
      status: 'available', timezone: 'America/Toronto', expires_at: new Date(+first.clock.time + 300000).toISOString(),
      available_slots: [
        { start: '2026-10-12T14:00:00.000-04:00', matches_preferred_time: true },
        { start: '2026-10-12T13:45:00.000-04:00', matches_preferred_time: false },
        { start: '2026-10-12T14:15:00.000-04:00', matches_preferred_time: false },
      ],
    });
    const args = first.bookingArgs(availability);
    expect(first.calendar.inserts).toBe(0);
    expect(await first.db.prisma.appointmentAction.count()).toBe(0);
    await second.send('create_appointment', args).expect(200)
      .expect(({ body }) => expect(body.status).toBe('stale_slot'));
    await first.send('get_business_information', {}, [], 'foreign-call').expect(200);
    await first.send('create_appointment', args, undefined, 'foreign-call').expect(200)
      .expect(({ body }) => expect(body.status).toBe('stale_slot'));
    const initial = await first.send('create_appointment', args, [
      { role: 'user', content: 'I’d like to book an estimate.' },
      { role: 'agent', content: 'I have ' + availability.available_slots[0].spoken_time + ' or ' + availability.available_slots[1].spoken_time + '.' },
      { role: 'user', content: 'The first time works for me.' },
    ]).expect(200);
    expect(initial.body.status).toBe('confirmed');
    const retries = await Promise.all([
      first.send('create_appointment', args).expect(200),
      first.send('create_appointment', args, undefined, first.id, first.otherApp).expect(200),
    ]);
    for (const retry of retries) expect(retry.body).toEqual(initial.body);
    expect(first.calendar.inserts).toBe(1);
    const saved = await first.db.prisma.appointment.findUniqueOrThrow({ where: { id: initial.body.appointment_id } });
    expect(saved.status).toBe('CONFIRMED');
    expect(saved.startTime).toEqual(new Date(availability.available_slots[0].start));
    expect(first.calendar.events.get(saved.googleCalendarEventId)).toMatchObject({ start: saved.startTime, end: saved.endTime });
    await first.send('create_appointment', { ...args, customer_name: 'Changed' }).expect(409);
    await first.send('create_appointment', { ...args, request_id: 'different' }).expect(409);
    await second.book();
    expect(second.calendar.inserts).toBe(1);
    expect(await first.db.prisma.smsNotification.count()).toBe(0);
  });

  it('returns only eligible local alternatives when the preferred time is outside the range', async () => {
    const h = await fixture('bicycle');
    const date = '2026-10-12';
    const r = await h.search({ date, preferred_time: '13:00', time_from: '14:00', time_to: '14:15' }).expect(200);
    expect(r.body).toMatchObject({
      status: 'available', timezone: 'America/Vancouver',
      available_slots: [
        { start: '2026-10-12T14:00:00.000-07:00', matches_preferred_time: false },
        { start: '2026-10-12T14:15:00.000-07:00', matches_preferred_time: false },
      ],
    });
    const empty = await h.search({ date, time_from: '14:07', time_to: '14:07' }).expect(200);
    expect(empty.body).toMatchObject({ status: 'no_availability', available_slots: [] });
    expect(empty.body).not.toHaveProperty('expires_at');
    expect(h.calendar.inserts).toBe(0);
  });

  it('rejects competing offers for the same Calendar time and rejects expired offers', async () => {
    const h = await fixture();
    const availability = (await h.search().expect(200)).body;
    const otherCall = 'competing-caller';
    await h.send('get_business_information', {}, undefined, otherCall).expect(200);
    const competing = (await h.search({}, otherCall).expect(200)).body;
    expect(competing.available_slots[0].start).toBe(availability.available_slots[0].start);
    await h.send('create_appointment', h.bookingArgs(availability)).expect(200)
      .expect(({ body }) => expect(body.status).toBe('confirmed'));
    await h.send('create_appointment', h.bookingArgs(competing), undefined, otherCall, h.otherApp).expect(200)
      .expect(({ body }) => expect(body.status).toBe('booking_conflict'));
    h.clock.time = new Date(availability.expires_at);
    await h.send('create_appointment', h.bookingArgs(availability, 1)).expect(200)
      .expect(({ body }) => expect(body.status).toBe('stale_slot'));
    expect(h.calendar.inserts).toBe(1);
  });

  it('returns a definitive Calendar failure without confirming or leaving a reservation', async () => {
    const h = await fixture();
    const args = h.bookingArgs((await h.search().expect(200)).body);
    vi.spyOn(h.calendar, 'insert').mockRejectedValueOnce(new CalendarWriteError(true));
    await h.send('create_appointment', args).expect(200)
      .expect(({ body }) => expect(body.status).toBe('provider_unavailable'));
    expect(h.calendar.events.size).toBe(0);
    expect(await h.db.prisma.appointment.count()).toBe(0);
    await h.send('create_appointment', { ...args, request_id: 'retry-after-failure' }).expect(200)
      .expect(({ body }) => expect(body.status).toBe('confirmed'));
  });

  it.each(['Calendar response', 'database commit'])('recovers a failed %s after Calendar inserts the event', async failure => {
    const h = await fixture();
    const args = h.bookingArgs((await h.search().expect(200)).body);
    if (failure === 'Calendar response') {
      const insert = h.calendar.insert.bind(h.calendar);
      vi.spyOn(h.calendar, 'insert').mockImplementationOnce(async (...input) => {
        await insert(...input);
        throw Error('lost provider response');
      });
    } else {
      vi.spyOn(h.store, 'confirm').mockRejectedValueOnce(Error('database commit failed'));
    }
    await h.send('create_appointment', args).expect(200)
      .expect(({ body }) => expect(body.status).toBe('operation_pending'));
    expect(h.calendar.events.size).toBe(1);
    expect(await h.db.prisma.appointment.count()).toBe(0);
    const journal = await h.db.prisma.appointmentAction.findFirstOrThrow({ where: { businessId: h.id } });
    expect(journal).toMatchObject({ evidence: null, state: 'UNCERTAIN' });
    if (failure === 'database commit') {
      await h.db.prisma.appointmentAction.update({ where: { id: journal.id }, data: { state: 'REVIEW' } });
    }
    h.clock.time = new Date(+h.clock.time + 300001);
    await h.send('create_appointment', args, undefined, h.id, h.otherApp).expect(200)
      .expect(({ body }) => expect(body.status).toBe('confirmed'));
    expect(h.calendar.inserts).toBe(1);
    expect(await h.db.prisma.appointment.count()).toBe(1);
  });

  it.each([false, true])('verifies in two access calls, then moves and cancels the original event (lost responses: %s)', async loseResponse => {
    const h = await fixture('painting', { private: true, area: true });
    const booked = await h.book();
    const saved = await h.db.prisma.appointment.findUniqueOrThrow({ where: { id: booked.appointment_id } });
    const { authorization, appointments } = await h.verify();
    expect(appointments).toMatchObject([{ appointment_id: booked.appointment_id, revision: 1 }]);
    expect(h.sender.sendSms).toHaveBeenCalledTimes(1);
    const appointment = appointments[0]!;
    const appointment_ref = { appointment_id: appointment.appointment_id, revision: appointment.revision, authorization };
    const busy = vi.spyOn(h.calendar, 'busy');
    const busyExcept = vi.spyOn(h.calendar, 'busyExcept');
    const available = (await h.send('check_availability', {
      appointment_ref, date: '2026-10-12', preferred_time: '09:15',
    }).expect(200)).body;
    expect(available.status).toBe('available');
    expect(busy).toHaveBeenCalledOnce();
    expect(busyExcept).toHaveBeenCalledOnce();
    const slot = available.available_slots[0];
    expect(slot).toMatchObject({ start: '2026-10-12T09:15:00.000-04:00', matches_preferred_time: true });
    expect(available.available_slots.map((option: { start: string }) => option.start)).not.toContain(appointment.start);
    const move = { request_id: 'move-1', appointment_ref, slot_id: slot.slot_id };
    const doMove = h.calendar.move.bind(h.calendar);
    const moved = vi.spyOn(h.calendar, 'move');
    if (loseResponse) {
      moved.mockImplementationOnce(async (...args) => {
        await doMove(...args);
        throw Error('lost move response');
      });
      await h.send('reschedule_appointment', move).expect(200)
        .expect(({ body }) => expect(body.status).toBe('operation_pending'));
      expect(await h.db.prisma.appointment.findUniqueOrThrow({ where: { id: saved.id } })).toMatchObject({ revision: 1, startTime: saved.startTime });
    }
    const { body: rescheduled } = await h.send('reschedule_appointment', move, undefined, h.id, h.otherApp).expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ status: 'rescheduled', appointment_id: booked.appointment_id, revision: 2 }));
    expect(moved).toHaveBeenCalledTimes(1);
    const newStart = new Date(slot.start);
    expect(h.calendar.events.get(saved.googleCalendarEventId)).toMatchObject({ start: newStart, location: saved.serviceAddress });
    expect(await h.db.prisma.appointment.findUniqueOrThrow({ where: { id: saved.id } })).toMatchObject({ revision: 2, startTime: newStart });
    const cancel = { request_id: 'cancel-1', appointment_ref: { ...appointment_ref, revision: rescheduled.revision } };
    const doCancel = h.calendar.cancel.bind(h.calendar);
    const cancelled = vi.spyOn(h.calendar, 'cancel');
    if (loseResponse) {
      cancelled.mockImplementationOnce(async (...args) => {
        await doCancel(...args);
        throw Error('lost cancellation response');
      });
      await h.send('cancel_appointment', cancel).expect(200)
        .expect(({ body }) => expect(body.status).toBe('operation_pending'));
      expect(await h.db.prisma.appointment.findUniqueOrThrow({ where: { id: saved.id } })).toMatchObject({ revision: 2, status: 'CONFIRMED' });
    }
    await h.send('cancel_appointment', cancel, undefined, h.id, h.otherApp).expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ status: 'cancelled', appointment_id: booked.appointment_id, revision: 3 }));
    await h.send('cancel_appointment', cancel).expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ status: 'cancelled', appointment_id: booked.appointment_id, revision: 3 }));
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(h.calendar.events.has(saved.googleCalendarEventId)).toBe(false);
    expect(h.calendar.inserts).toBe(1);
    expect(await h.db.prisma.appointment.findUniqueOrThrow({ where: { id: saved.id } })).toMatchObject({ revision: 3, status: 'CANCELLED' });
  });

  it('rejects changes using a grant for another customer or call', async () => {
    const h = await fixture('bicycle', { private: true });
    const own = await h.book();
    const other = await h.book(0, otherPhone);
    const { authorization } = await h.verify();
    const otherRef = { appointment_id: other.appointment_id, revision: other.revision, authorization };
    await h.send('cancel_appointment', { request_id: 'wrong-customer', appointment_ref: otherRef }).expect(200)
      .expect(({ body }) => expect(body.status).toBe('verification_required'));
    await h.send('reschedule_appointment', { request_id: 'wrong-customer', appointment_ref: otherRef, slot_id: randomUUID() }).expect(200)
      .expect(({ body }) => expect(body.status).toBe('verification_required'));
    const ownRef = { appointment_id: own.appointment_id, revision: own.revision, authorization };
    await h.send('get_business_information', {}, undefined, 'wrong-call').expect(200);
    await h.send('cancel_appointment', { request_id: 'wrong-call', appointment_ref: ownRef }, undefined, 'wrong-call').expect(200)
      .expect(({ body }) => expect(body.status).toBe('verification_required'));
    expect(h.calendar.events.size).toBe(2);
    expect(await h.db.prisma.appointment.count({ where: { businessId: h.id, revision: 1, status: 'CONFIRMED' } })).toBe(2);
  });

  it('saves a manual quote lead directly and requires verification for alternate numbers', async () => {
    const h = await fixture();
    const args = { request_id: 'lead-1', customer_phone: phone, problem_description: 'a manual quote' };
    await h.send('create_lead', { ...args, customer_phone: otherPhone }).expect(200)
      .expect(({ body }) => expect(body.status).toBe('verification_required'));
    const first = await h.send('create_lead', args).expect(200);
    const retry = await h.send('create_lead', args, undefined, h.id, h.otherApp).expect(200);
    expect(first.body.status).toBe('lead_recorded');
    expect(retry.body).toEqual(first.body);
    await h.send('create_lead', { ...args, problem_description: 'changed' }).expect(409);
    await h.send('create_lead', { ...args, request_id: 'duplicate' }).expect(409);
    expect(await h.db.prisma.lead.count()).toBe(1);
    expect(await h.db.prisma.lead.findUniqueOrThrow({ where: { id: first.body.lead_id } })).toMatchObject({ businessId: h.id, callerNumber: phone });
    expect(await h.db.prisma.staffFollowUp.count()).toBe(0);
    expect(await h.db.prisma.smsNotification.count()).toBe(0);
  });
}
