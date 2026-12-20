import { describe, expect, it, vi } from 'vitest';
import twilio from 'twilio';
import { parseEnv } from '../src/config/env.js';
import { TwilioSmsSender } from '../src/integrations/twilio/sms.service.js';
import { testEnv } from './helpers.js';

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
});
