import type { Logger } from 'pino';
import type { SmsSender } from '../../integrations/twilio/sms.service.js';
import { providerResult, type NotificationStore, type PendingSms, type SmsResult } from './notification.repository.js';

export interface BookingNotifications { wake(): void }

function failure(error: unknown): SmsResult {
  const value = error as { status?: unknown; code?: unknown } | null;
  const rejected = typeof value?.status === 'number' && value.status >= 400 && value.status < 500;
  return { state: rejected ? 'FAILED' : 'UNKNOWN',
    ...(value?.status === 429 && value.code === 20429 ? { retryable: true } : {}),
    errorCode: typeof value?.code === 'number' && Number.isInteger(value.code) ? `TWILIO_${value.code}` : 'SMS_REQUEST_FAILED' };
}

export class SmsDispatcher implements BookingNotifications {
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
    this.active = this.dispatch().then(async () => {
      if (!this.stopping) await this.store.reconcile?.(this.sender);
    }).catch(() => {
      this.logger.error({ code: 'SMS_DISPATCH_FAILED' }, 'SMS dispatch failed; pending notifications remain queued');
    }).finally(() => { this.active = undefined; });
    return this.active;
  }
  private async dispatch() {
    for (let count = 0; count < 25 && !this.stopping; count++) {
      const notification = await this.store.claimNext();
      if (!notification) return;
      // Finish an in-flight claim even during graceful shutdown; stop before claiming the next row.
      const send = async (input: PendingSms): Promise<SmsResult> => {
        try {
          const message = await this.sender.sendSms({ to: input.recipient, body: input.body,
            ...(input.submissionId ? { submissionId: input.submissionId } : {}) });
          return providerResult(message.status ?? 'accepted', message.sid,
            message.errorCode ? 'TWILIO_' + message.errorCode : undefined) ?? { state: 'ACCEPTED', twilioSid: message.sid };
        } catch (error) { return failure(error); }
      };
      const submit = async (input: PendingSms) => {
        const result = await send(input);
        this.logger.info({ notificationId: input.id, state: result.state, code: result.errorCode }, 'SMS submission outcome');
        return result;
      };
      try {
        await this.store.submit(notification, submit);
      }
      catch {
        this.logger.error({ notificationId: notification.id, code: 'SMS_DISPATCH_INTERRUPTED' }, 'SMS processing was interrupted');
        continue;
      }
    }
  }
  async stop() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    await this.active;
  }
}
