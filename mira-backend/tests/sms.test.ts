import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import twilio from 'twilio';
import { parseEnv } from '../src/config/env.js';
import { createApp } from '../src/app.js';
import { AppointmentService } from '../src/modules/appointments/appointment.service.js';
import { bookingSms } from '../src/modules/notifications/booking-sms.js';
import { SmsDispatcher } from '../src/modules/notifications/notification.service.js';
import { TwilioSmsSender } from '../src/integrations/twilio/sms.service.js';
import { createLogger } from '../src/utils/logger.js';
import { booking, callBooking, FakeCalendar, MemoryLock, MemoryStore, now, testEnv } from './helpers.js';

const mock = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('twilio', () => ({ default: vi.fn(function () { return { messages: { create: mock.create } }; }) }));
const smsEnv = () => ({ ...testEnv(), SMS_ENABLED: true, TWILIO_ACCOUNT_SID: 'AC' + '1'.repeat(32), TWILIO_AUTH_TOKEN: 'private-token', TWILIO_PHONE_NUMBER: '+15195550124' });
function setup(enabled = true) {
  const store = new MemoryStore(), calendar = new FakeCalendar(), lock = new MemoryLock(), logger = createLogger('silent');
  const sender = { sendSms: vi.fn().mockResolvedValue({ sid: 'SM-test' }) };
  const dispatcher = new SmsDispatcher(store, sender, logger);
  const service = new AppointmentService(store, calendar, lock, now, enabled ? dispatcher : undefined);
  const app = createApp({ env: enabled ? smsEnv() : testEnv(), store, calendar, lock, logger, now, notifications: dispatcher });
  return { store, calendar, lock, logger, sender, dispatcher, service, app };
}
function signed(body: object) {
  const raw = JSON.stringify(body), time = Date.now();
  return { raw, signature: `v=${time},d=${createHmac('sha256', testEnv().RETELL_API_KEY!).update(raw + time).digest('hex')}` };
}
const call = { callId: 'call-sms', agentId: 'agent-demo' };
const callInput = { ...callBooking({ sms_consent: true }), business_id: 'demo-business' };

describe('SMS configuration and adapter', () => {
  it('defaults off and requires all credentials and an E.164 sender only when enabled', () => {
    const base = { OPERATOR_API_KEY: testEnv().OPERATOR_API_KEY, DATABASE_URL: testEnv().DATABASE_URL };
    expect(parseEnv(base).SMS_ENABLED).toBe(false);
    expect(() => parseEnv({ ...base, SMS_ENABLED: 'true' })).toThrow();
    const good = { ...base, SMS_ENABLED: 'true', TWILIO_ACCOUNT_SID: 'AC-test', TWILIO_AUTH_TOKEN: 'secret', TWILIO_PHONE_NUMBER: '+15195550124' };
    expect(parseEnv(good).SMS_ENABLED).toBe(true);
    for (const key of ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_PHONE_NUMBER']) expect(() => parseEnv({ ...good, [key]: '' })).toThrow();
    expect(() => parseEnv({ ...good, TWILIO_PHONE_NUMBER: '5195550124' })).toThrow();
  });
  it('uses the configured sender with bounded timeout and no automatic retry', async () => {
    mock.create.mockResolvedValueOnce({ sid: 'SM-created' });
    const env = smsEnv(), sender = new TwilioSmsSender(env);
    expect(twilio).toHaveBeenLastCalledWith(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN, { timeout: 8000, autoRetry: false });
    await expect(sender.sendSms({ to: '+15195550123', body: 'Confirmed' })).resolves.toEqual({ sid: 'SM-created' });
    expect(mock.create).toHaveBeenLastCalledWith({ from: env.TWILIO_PHONE_NUMBER, to: '+15195550123', body: 'Confirmed' });
  });
  it('formats business-local appointment dates with DST and business contact information', () => {
    const business = { name: 'Mira Plumbing', timezone: 'America/Toronto', phoneNumber: '+15195550124' };
    expect(bookingSms(business, 'Pipe repair', new Date('2026-07-01T13:00:00Z'))).toContain('9:00 a.m. EDT');
    const winter = bookingSms(business, 'Pipe repair', new Date('2026-12-01T14:00:00Z'));
    expect(winter).toContain('Tue, Dec 1, 2026 at 9:00 a.m. EST (America/Toronto)');
    expect(winter).toContain('Mira Plumbing'); expect(winter).toContain('Pipe repair'); expect(winter).toContain(business.phoneNumber);
  });
});

describe('Booking confirmations', () => {
  it.each([false, undefined])('requires explicit saved consent (%s)', async consent => {
    const { service, store, sender, dispatcher } = setup();
    const input = { ...booking(), sms_consent: consent };
    await service.create(input as ReturnType<typeof booking>);
    await dispatcher.run();
    expect(store.notifications.size).toBe(0); expect(sender.sendSms).not.toHaveBeenCalled();
  });
  it('does not queue notifications while SMS is disabled', async () => {
    const { service, store } = setup(false);
    await service.create(booking({ sms_consent: true })); expect(store.notifications.size).toBe(0);
  });
  it('sends only after persistence and releasing the calendar lock, once across repeated bookings', async () => {
    const { service, store, lock, sender, dispatcher } = setup();
    let held = false;
    const original = lock.withLock.bind(lock);
    vi.spyOn(lock, 'withLock').mockImplementation((id, operation) => original(id, async assertHeld => {
      held = true; try { return await operation(assertHeld); } finally { held = false; }
    }));
    sender.sendSms.mockImplementation(async () => {
      expect(held).toBe(false); expect(store.appointments.size).toBe(1);
      expect([...store.attempts.values()][0]!.state).toBe('CONFIRMED');
      expect([...store.notifications.values()][0]!.state).toBe('CLAIMED');
      return { sid: 'SM-test' };
    });
    const input = booking({ sms_consent: true });
    const result = await service.create(input); await dispatcher.run();
    expect((await service.create(input)).appointment_id).toBe(result.appointment_id); await dispatcher.run();
    expect(store.notifications.size).toBe(1); expect(sender.sendSms).toHaveBeenCalledTimes(1);
    expect([...store.notifications.values()][0]).toMatchObject({ state: 'ACCEPTED', twilioSid: 'SM-test' });
  });
  it('queues Retell confirmations until a signed end event, and ignores duplicates and late start events', async () => {
    const { service, store, app, sender, dispatcher } = setup();
    await service.create(callInput, call); await dispatcher.run(); expect(sender.sendSms).not.toHaveBeenCalled();
    const ended = signed({ event: 'call_ended', call: { call_id: call.callId, agent_id: call.agentId } });
    expect((await request(app).post('/api/webhooks/retell').send(JSON.parse(ended.raw))).status).toBe(401);
    expect(sender.sendSms).not.toHaveBeenCalled();
    for (const event of ['call_ended', 'call_ended', 'call_analyzed', 'call_started']) {
      const payload = signed({ event, call: { call_id: call.callId, agent_id: call.agentId } });
      expect((await request(app).post('/api/webhooks/retell').set('x-retell-signature', payload.signature).set('Content-Type', 'application/json').send(payload.raw)).status).toBe(204);
      await dispatcher.run();
    }
    await service.create(callInput, call); await dispatcher.run();
    expect(sender.sendSms).toHaveBeenCalledTimes(1); expect(store.notifications.size).toBe(1);
  });
  it.each(['call_ended', 'call_analyzed'] as const)('handles %s arriving before the booking is saved', async event => {
    const { service, store, sender, dispatcher } = setup();
    await store.recordWebhook({ event, businessId: 'demo-business', callId: call.callId, rank: event === 'call_ended' ? 2 : 3, status: 'ended' });
    await service.create(callInput, call); await dispatcher.run();
    expect(sender.sendSms).toHaveBeenCalledTimes(1);
  });
  it('does not queue or send after a failed calendar insert', async () => {
    const { service, store, calendar, sender, dispatcher } = setup();
    vi.spyOn(calendar, 'insert').mockRejectedValueOnce(new Error('calendar timeout'));
    await expect(service.create(booking({ sms_consent: true }))).rejects.toMatchObject({ code: 'BOOKING_RECONCILIATION_REQUIRED' });
    await dispatcher.run(); expect(store.notifications.size).toBe(0); expect(sender.sendSms).not.toHaveBeenCalled();
  });
  it('never sends before a failed confirmation save is recovered', async () => {
    const { service, store, sender, dispatcher } = setup();
    vi.spyOn(store, 'confirm').mockRejectedValueOnce(new Error('private database failure'));
    await expect(service.create(booking({ sms_consent: true }))).rejects.toMatchObject({ code: 'BOOKING_RECONCILIATION_REQUIRED' });
    await dispatcher.run(); expect(sender.sendSms).not.toHaveBeenCalled();
    await service.reconcile((await store.unresolved('demo-business'))[0]!); await dispatcher.run();
    expect(sender.sendSms).toHaveBeenCalledTimes(1);
  });
  it.each([
    { error: { status: 400, code: 21211, message: 'PRIVATE_PHONE' }, state: 'FAILED' },
    { error: { code: 'ETIMEDOUT', message: 'PRIVATE_TOKEN' }, state: 'UNKNOWN' },
  ])('keeps bookings and webhooks successful when SMS ends in $state', async ({ error, state }) => {
    const { service, store, sender, dispatcher, logger, app } = setup();
    const logs = vi.spyOn(logger, 'warn'); sender.sendSms.mockRejectedValue(error);
    const result = await service.create(callInput, call); expect(result.success).toBe(true);
    const payload = signed({ event: 'call_ended', call: { call_id: call.callId, agent_id: call.agentId } });
    expect((await request(app).post('/api/webhooks/retell').set('x-retell-signature', payload.signature).set('Content-Type', 'application/json').send(payload.raw)).status).toBe(204);
    await dispatcher.run(); await service.create(callInput, call); await dispatcher.run();
    expect(sender.sendSms).toHaveBeenCalledTimes(1);
    expect([...store.notifications.values()][0]!.state).toBe(state);
    const serialized = JSON.stringify(logs.mock.calls);
    expect(serialized).not.toContain('PRIVATE'); expect(serialized).not.toContain(callInput.customer_phone); expect(serialized).not.toContain('private-token');
  });
  it('never resends when saving the Twilio result fails or a process restarts after a claim', async () => {
    const { service, store, sender, dispatcher, logger } = setup();
    vi.spyOn(store, 'complete').mockRejectedValueOnce(new Error('PRIVATE_DB'));
    await service.create(booking({ sms_consent: true })); await dispatcher.run();
    expect([...store.notifications.values()][0]!.state).toBe('CLAIMED');
    const restarted = new SmsDispatcher(store, sender, logger); await restarted.run();
    expect(sender.sendSms).toHaveBeenCalledTimes(1);
  });
  it('recovers pending work on startup, polls, and stops taking work during shutdown', async () => {
    const { store, sender, dispatcher, logger } = setup();
    const service = new AppointmentService(store, new FakeCalendar(), new MemoryLock(), now, { enabled: true, wake() {} });
    await service.create(booking({ sms_consent: true }));
    const restarted = new SmsDispatcher(store, sender, logger); restarted.start(); await restarted.run();
    expect(sender.sendSms).toHaveBeenCalledTimes(1); await restarted.stop(); await dispatcher.stop();
    await service.create(booking({ sms_consent: true, booking_request_id: 'second', appointment_start: '2026-10-12T11:00:00-04:00' }));
    await restarted.run(); expect(sender.sendSms).toHaveBeenCalledTimes(1);
  });
  it('polls pending notifications every five seconds without overlapping requests', async () => {
    vi.useFakeTimers();
    const { store, sender, dispatcher } = setup();
    try {
      dispatcher.start(); await dispatcher.run();
      const service = new AppointmentService(store, new FakeCalendar(), new MemoryLock(), now, { enabled: true, wake() {} });
      await service.create(booking({ sms_consent: true }));
      await vi.advanceTimersByTimeAsync(4999); expect(sender.sendSms).not.toHaveBeenCalled();
      let release!: () => void;
      sender.sendSms.mockImplementationOnce(() => new Promise<{ sid: string }>(resolve => { release = () => resolve({ sid: 'SM-polled' }); }));
      await vi.advanceTimersByTimeAsync(1); expect(sender.sendSms).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10000); expect(sender.sendSms).toHaveBeenCalledTimes(1);
      release(); await dispatcher.run();
    } finally { await dispatcher.stop(); vi.useRealTimers(); }
  });
  it('finishes a claim already in progress during graceful shutdown', async () => {
    const { store, sender, dispatcher } = setup();
    const service = new AppointmentService(store, new FakeCalendar(), new MemoryLock(), now, { enabled: true, wake() {} });
    await service.create(booking({ sms_consent: true }));
    let release!: () => void, signalClaim!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const claimed = new Promise<void>(resolve => { signalClaim = resolve; });
    const claimNext = store.claimNext.bind(store);
    vi.spyOn(store, 'claimNext').mockImplementationOnce(async () => {
      const row = await claimNext(); signalClaim(); await gate; return row;
    });
    const running = dispatcher.run(); await claimed;
    const stopped = dispatcher.stop(); release(); await Promise.all([running, stopped]);
    expect(sender.sendSms).toHaveBeenCalledTimes(1);
    expect([...store.notifications.values()][0]!.state).toBe('ACCEPTED');
  });
});
