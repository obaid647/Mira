import twilio from 'twilio';
import type { Env } from '../../config/env.js';

export interface SmsSender {
  sendSms(input: { to: string; body: string; submissionId?: string }): Promise<{ sid: string; status?: string; errorCode?: number | null }>;
  readMessage?(sid: string): Promise<{ sid: string; status: string; errorCode?: number | null; from: string; to: string; dateCreated: Date }>;
}

export class TwilioSmsSender implements SmsSender {
  private client;
  private from: string;
  constructor(private env: Env) {
    if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || !env.TWILIO_PHONE_NUMBER) throw new Error('SMS configuration is incomplete');
    this.client = twilio(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN, { timeout: 8000, autoRetry: false });
    this.from = env.TWILIO_PHONE_NUMBER;
  }
  async sendSms({ to, body, submissionId }: { to: string; body: string; submissionId?: string }) {
    if (!this.env.SMS_ENABLED) throw new Error('SMS is disabled');
    const origin = this.env.TWILIO_WEBHOOK_ORIGIN;
    const statusCallback = origin && submissionId ? origin + '/api/webhooks/twilio/status?submission=' + submissionId : undefined;
    const message = await this.client.messages.create({ to, from: this.from, body, ...(statusCallback ? { statusCallback } : {}) });
    return { sid: message.sid, ...(message.status ? { status: message.status, errorCode: message.errorCode } : {}) };
  }
  async readMessage(sid: string) {
    const message = await this.client.messages(sid).fetch();
    return { sid: message.sid, status: message.status, errorCode: message.errorCode,
      from: message.from, to: message.to, dateCreated: message.dateCreated };
  }
}
