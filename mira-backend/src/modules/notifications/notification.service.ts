import type { Logger } from 'pino';
import type { SmsSender } from '../../integrations/twilio/sms.service.js';
import type { NotificationStore, SmsResult } from './notification.repository.js';

export interface BookingNotifications { enabled: boolean; wake(): void }

function failure(error: unknown): SmsResult {
  const value = error as { status?: unknown; code?: unknown } | null;
  const rejected = typeof value?.status === 'number' && value.status >= 400 && value.status < 500;
  return { state: rejected ? 'FAILED' : 'UNKNOWN', errorCode: typeof value?.code === 'number' && Number.isInteger(value.code) ? `TWILIO_${value.code}` : 'SMS_REQUEST_FAILED' };
}

export class SmsDispatcher implements BookingNotifications {
  readonly enabled = true;
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  private stopping = false;
  constructor(private store: NotificationStore, private sender: SmsSender, private logger: Logger) {}
  start() {
    if (this.timer || this.stopping) return;
    this.timer = setInterval(() => this.wake(), 5000);
    this.timer.unref();
    this.wake();
  }
  wake() { void this.run(); }
  run(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (this.active) return this.active;
    this.active = this.dispatch().catch(() => {
      this.logger.error({ code: 'SMS_DISPATCH_FAILED' }, 'SMS dispatch failed; pending notifications remain queued');
    }).finally(() => { this.active = undefined; });
    return this.active;
  }
  private async dispatch() {
    for (let count = 0; count < 25 && !this.stopping; count++) {
      const notification = await this.store.claimNext();
      if (!notification) return;
      // Finish an in-flight claim even during graceful shutdown; stop before claiming the next row.
      let result: SmsResult;
      try {
        const message = await this.sender.sendSms({ to: notification.recipient, body: notification.body });
        result = { state: 'ACCEPTED', twilioSid: message.sid };
      } catch (error) { result = failure(error); }
      try { await this.store.complete(notification.id, result); }
      catch {
        this.logger.error({ notificationId: notification.id, code: 'SMS_RESULT_SAVE_FAILED' }, 'SMS result could not be saved; the claim will not be retried');
        continue;
      }
      const metadata = { notificationId: notification.id, state: result.state, code: result.errorCode };
      if (result.state === 'ACCEPTED') this.logger.info(metadata, 'SMS accepted by Twilio');
      else this.logger.warn(metadata, 'SMS attempt unsuccessful; no automatic resend');
    }
  }
  async stop() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    await this.active;
  }
}
