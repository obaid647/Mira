import type { Prisma, PrismaClient, SmsState } from '../../generated/prisma/client.js';
import type { BookingLock } from '../../types/domain.js';
import type { SmsSender } from '../../integrations/twilio/sms.service.js';
import { advisoryKey } from '../appointments/booking-lock.js';
import { digest } from '../appointments/verification.js';

const finalStates: SmsState[] = ['DELIVERED', 'FAILED', 'UNDELIVERED', 'INVALIDATED', 'SUPPRESSED'];
export const recipientResource = (sender: string, recipient: string) => 'sms:' + digest([sender, recipient]);
const subscription = (sender: string, recipient: string) => ({ sender_recipient: { sender, recipient } });
export const optedOut = (code?: string) => code === 'TWILIO_21610' || code === 'TWILIO_30630';

export function providerResult(status: string, sid: string, code?: string): { state: SmsState; twilioSid: string; errorCode?: string } | undefined {
  const states: Record<string, SmsState> = {
    accepted: 'ACCEPTED', scheduled: 'ACCEPTED', queued: 'ACCEPTED', sending: 'ACCEPTED', sent: 'ACCEPTED',
    delivered: 'DELIVERED', failed: 'FAILED', undelivered: 'UNDELIVERED', canceled: 'FAILED',
  };
  const state = Object.hasOwn(states, status) ? states[status] : undefined;
  if (state) return { state, twilioSid: sid, ...(code ? { errorCode: code } : {}) };
}

async function messageLock(tx: Prisma.TransactionClient, id: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${advisoryKey('sms-message:' + id)}::bigint)`;
}

export class NotificationRepository {
  constructor(private db: PrismaClient, private lock: BookingLock, private now = () => new Date()) {}

  async startVerification(input: { businessId: string; retellCallId: string; recipient: string; sender: string; submissionId: string }) {
    return this.db.smsNotification.create({ data: {
      ...input, eventKey: 'appointment-verification', body: '', state: 'CLAIMED', dispatchStartedAt: this.now(), attempts: 1,
    } });
  }

  async finishVerification(id: string, returned: { sid: string; status?: string; errorCode?: number | null } | undefined) {
    const code = returned?.errorCode ? 'TWILIO_' + returned.errorCode : undefined;
    const result = returned && providerResult(returned.status ?? '', returned.sid, code);
    await this.db.$transaction(async tx => {
      await messageLock(tx, id);
      const row = await tx.smsNotification.findUnique({ where: { id } });
      if (!row || finalStates.includes(row.state) || (row.twilioSid && row.twilioSid !== returned?.sid)) return;
      await tx.smsNotification.update({ where: { id }, data: {
        ...(result ?? { state: 'UNKNOWN', twilioSid: returned?.sid }), completedAt: this.now(),
      } });
    });
  }

  async providerCallback(submissionId: string | undefined, sid: string, status: string, code?: string) {
    const result = providerResult(status, sid, code);
    if (!result) return;
    const target = await this.db.$transaction(async tx => {
      const selector = submissionId ? { submissionId } : { twilioSid: sid };
      const identified = await tx.smsNotification.findUnique({ where: selector, select: { id: true } });
      if (!identified) return;
      await messageLock(tx, identified.id);
      const row = await tx.smsNotification.findUnique({ where: selector });
      if (!row || (row.twilioSid && row.twilioSid !== sid)) return;
      const received = await tx.smsProviderEvent.createMany({ skipDuplicates: true, data: {
        businessId: row.businessId, notificationId: row.id, messageSid: sid, providerStatus: status, errorCode: code ?? '',
      } });
      if (received.count && !finalStates.includes(row.state)) {
        await tx.smsNotification.update({ where: { id: row.id }, data: { ...result, completedAt: this.now(), errorCode: code ?? null } });
      }
      return row;
    });
    if (optedOut(code) && target?.sender) {
      const { sender, recipient, dispatchStartedAt } = target;
      await this.lock.withLock(recipientResource(sender, recipient),
        () => this.suppressSender(sender, recipient, this.now(), null, undefined, dispatchStartedAt ?? undefined));
    }
  }

  async suppressSender(sender: string, recipient: string, now: Date, stopSid: string | null, providerAt?: Date, attemptedAt?: Date) {
    await this.db.$transaction(async tx => {
      if (stopSid && !(await tx.smsInboundEvent.createMany({
        skipDuplicates: true, data: { sid: stopSid, sender, keyword: 'STOP' },
      })).count) return;
      const existing = await tx.smsSenderSuppression.findUnique({ where: subscription(sender, recipient) });
      if (existing?.providerAt && ((providerAt && providerAt < existing.providerAt)
        || (!existing.blocked && attemptedAt && attemptedAt < existing.providerAt))) return;
      if (existing?.blocked && !stopSid && !providerAt) return;
      const data = { blocked: true, stopSid, providerAt: providerAt ?? null, consentAfter: now };
      await tx.smsSenderSuppression.upsert({
        where: subscription(sender, recipient), create: { sender, recipient, ...data }, update: data,
      });
    });
  }

  async restoreSender(sender: string, recipient: string, sid: string, at: Date, now: Date, read: SmsSender['readMessage']) {
    const current = await this.db.smsSenderSuppression.findUnique({ where: subscription(sender, recipient) });
    let prior = current?.providerAt;
    if (current?.blocked && current.stopSid && !prior && read) {
      const stop = await read(current.stopSid);
      if (stop.from === recipient && stop.to === sender) prior = stop.dateCreated;
    }
    if (current?.blocked && at <= (prior ?? current.consentAfter)) return;
    await this.db.$transaction(async tx => {
      if (!(await tx.smsInboundEvent.createMany({ skipDuplicates: true, data: { sid, sender, keyword: 'START' } })).count) return;
      if (current?.providerAt && at <= current.providerAt) return;
      const data = { blocked: false, providerAt: at, stopSid: null, consentAfter: now };
      await tx.smsSenderSuppression.upsert({
        where: subscription(sender, recipient), create: { sender, recipient, ...data }, update: data,
      });
    });
  }
}
