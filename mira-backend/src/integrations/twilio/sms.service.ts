import twilio from 'twilio';
import type { Env } from '../../config/env.js';

export interface SmsSender {
  sendSms(input: { to: string; body: string }): Promise<{ sid: string }>;
}

export class TwilioSmsSender implements SmsSender {
  private client;
  private from: string;
  constructor(env: Env) {
    if (!env.SMS_ENABLED || !env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || !env.TWILIO_PHONE_NUMBER) throw new Error('SMS configuration is incomplete');
    this.client = twilio(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN, { timeout: 8000, autoRetry: false });
    this.from = env.TWILIO_PHONE_NUMBER;
  }
  async sendSms({ to, body }: { to: string; body: string }) {
    const message = await this.client.messages.create({ to, from: this.from, body });
    return { sid: message.sid };
  }
}
