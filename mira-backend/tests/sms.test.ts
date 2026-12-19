import { describe, expect, it, vi } from 'vitest';
import twilio from 'twilio';
import { parseEnv } from '../src/config/env.js';
import { bookingSms } from '../src/modules/notifications/booking-sms.js';
import { evaluatePreparedConfirmation, preparedTranscriptDigest } from '../src/modules/appointments/prepared-confirmation.js';
import { SmsDispatcher } from '../src/modules/notifications/notification.service.js';
import { TwilioSmsSender } from '../src/integrations/twilio/sms.service.js';
import { createLogger } from '../src/utils/logger.js';
import { MemoryStore, testEnv } from './helpers.js';
import type { CallContext } from '../src/types/domain.js';

const mock = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('twilio', () => ({ default: vi.fn(function () { return { messages: { create: mock.create } }; }) }));
const smsEnv = () => ({ ...testEnv(), SMS_ENABLED: true, TWILIO_ACCOUNT_SID: 'AC' + '1'.repeat(32), TWILIO_AUTH_TOKEN: 'private-token',
  TWILIO_PHONE_NUMBER: '+15195550124', TWILIO_WEBHOOK_ORIGIN: 'https://staging.example.test' });

describe('SMS adapter and consent', () => {
  it('defaults off and requires Twilio credentials and a production HTTPS callback origin', () => {
    const base = { OPERATOR_API_KEY: testEnv().OPERATOR_API_KEY, DATABASE_URL: testEnv().DATABASE_URL };
    expect(parseEnv(base).SMS_ENABLED).toBe(false);
    expect(() => parseEnv({ ...base, SMS_ENABLED: 'true' })).toThrow();
    const config = { ...base, NODE_ENV: 'production', SMS_ENABLED: 'true', GOOGLE_REDIRECT_URI: 'https://staging.example.test/google',
      TWILIO_ACCOUNT_SID: 'AC-test', TWILIO_AUTH_TOKEN: 'secret', TWILIO_PHONE_NUMBER: '+15195550124' };
    expect(() => parseEnv(config)).toThrow();
    expect(parseEnv({ ...config, TWILIO_WEBHOOK_ORIGIN: 'https://staging.example.test' }).SMS_ENABLED).toBe(true);
  });
  it('uses the shared sender, attempt-specific signed callback URL and bounded provider timeout', async () => {
    mock.create.mockResolvedValueOnce({ sid: 'SM-created', status: 'queued' });
    const env = smsEnv(), sender = new TwilioSmsSender(env);
    expect(twilio).toHaveBeenLastCalledWith(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN, { timeout: 8000, autoRetry: false });
    await expect(sender.sendSms({ to: '+15195550123', body: 'Confirmed', submissionId: 'attempt' })).resolves.toMatchObject({ sid: 'SM-created', status: 'queued' });
    expect(mock.create).toHaveBeenLastCalledWith({ from: env.TWILIO_PHONE_NUMBER, to: '+15195550123', body: 'Confirmed',
      statusCallback: 'https://staging.example.test/api/webhooks/twilio/status?submission=attempt' });
  });
  it('renders lifecycle text using the appointment timezone across DST', () => {
    const business = { name: 'Test Business', timezone: 'America/Toronto', phoneNumber: '+15195550124' };
    expect(bookingSms(business, 'Visit', new Date('2026-07-01T13:00:00Z'))).toContain('9:00 a.m. EDT');
    expect(bookingSms(business, 'Visit', new Date('2026-12-01T14:00:00Z'), 'appointment-rescheduled', 'Approved Site'))
      .toContain('moved to Tue, Dec 1, 2026 at 9:00 a.m. EST (America/Toronto) at Approved Site');
    expect(bookingSms(business, 'Visit', new Date('2026-12-01T14:00:00Z'), 'appointment-cancelled')).toContain('was cancelled');
  });
  it('requires an independent affirmative reply for each consent purpose', () => {
    const questions = [
      { purpose: 'appointment_updates' as const, question: 'May I send updates?' },
      { purpose: 'reminders' as const, question: 'May I send a reminder?' },
    ];
    const ask = (question: string, answer = 'Yes'): NonNullable<CallContext['turns']> =>
      [{ role: 'agent', content: question }, { role: 'user', content: answer }];
    const action = 'May I book the appointment?';
    const proposal = { question: action, turnCount: 0, transcriptDigest: preparedTranscriptDigest([]) };
    const evaluate = (turns: NonNullable<CallContext['turns']>) => evaluatePreparedConfirmation({ turns }, proposal, questions);
    expect(evaluate(ask(action, 'Sure'))).toEqual({ status: 'confirmed', smsGranted: [] });
    expect(evaluate([...ask(' MAY I SEND  UPDATES! '), ...ask(questions[1]!.question, 'No'), ...ask(action)])).toEqual({
      status: 'confirmed', smsGranted: ['appointment_updates'],
    });
    expect(evaluate([...ask(questions[0]!.question, 'Okay'), ...ask(questions[1]!.question, 'Yes if it is free'), ...ask(action)]))
      .toEqual({ status: 'confirmed', smsGranted: [] });
    expect(evaluate([...ask(questions[1]!.question), ...ask(questions[0]!.question), ...ask(action)]))
      .toEqual({ status: 'confirmed', smsGranted: [] });
    expect(evaluate([...ask(questions[1]!.question), ...ask(questions[1]!.question, 'No'), ...ask(action)]))
      .toEqual({ status: 'confirmed', smsGranted: [] });
    expect(evaluate([...ask(questions[0]!.question), ...ask(action, 'Wait'), ...ask(action, 'Okay')]))
      .toEqual({ status: 'confirmed', smsGranted: [] });
    expect(evaluate(ask(questions[1]!.question))).toMatchObject({ status: 'confirmation_required', reason: 'readback_missing' });
    expect(evaluate(ask(action, 'Which date?'))).toMatchObject({ status: 'confirmation_required', reason: 'reply_unclear' });
  });
});

describe('SMS dispatcher', () => {
  const seed = (store: MemoryStore, id: string) => store.notifications.set(id, {
    id, appointmentId: 'appointment', recipient: '+15195550123', body: 'Private body', retellCallId: null, state: 'PENDING',
  });
  it.each([
    { error: { status: 400, code: 21211 }, state: 'FAILED' },
    { error: { code: 'ETIMEDOUT' }, state: 'UNKNOWN' },
  ])('records $state and never blindly resends', async ({ error, state }) => {
    const store = new MemoryStore(), logger = createLogger('silent');
    const sender = { sendSms: vi.fn().mockRejectedValue({ ...error, message: 'PRIVATE_PROVIDER_ERROR' }) };
    const logs = vi.spyOn(logger, 'info');
    seed(store, 'sms');
    await new SmsDispatcher(store, sender, logger).run();
    await new SmsDispatcher(store, sender, logger).run();
    expect(store.notifications.get('sms')?.state).toBe(state);
    expect(sender.sendSms).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logs.mock.calls)).not.toMatch(/PRIVATE_PROVIDER_ERROR|15195550123|Private body/);
  });
  it('polls durable pending work without overlapping and stops taking claims after shutdown', async () => {
    vi.useFakeTimers();
    try {
      const store = new MemoryStore(), sender = { sendSms: vi.fn().mockResolvedValue({ sid: 'SM-once' }) };
      const worker = new SmsDispatcher(store, sender, createLogger('silent'));
      worker.start();
      await worker.run();
      seed(store, 'first');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(store.notifications.get('first')).toMatchObject({ state: 'ACCEPTED', twilioSid: 'SM-once' });
      await worker.stop();
      seed(store, 'second');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sender.sendSms).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});
