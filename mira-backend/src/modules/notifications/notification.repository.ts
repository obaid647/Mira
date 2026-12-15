import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient, SmsState } from '../../generated/prisma/client.js';
import type { BookingLock, Store } from '../../types/domain.js';
import type { SmsSender } from '../../integrations/twilio/sms.service.js';
import { advisoryKey } from '../appointments/booking-lock.js';
import { digest } from '../appointments/verification.js';
import { customerSmsAllowed, queuedSms, reminderEvent, reminderPurpose, updatePurpose } from './appointment-notifications.js';

export interface PendingSms { id: string; recipient: string; body: string; submissionId?: string }
export interface SmsResult {
  state: 'ACCEPTED' | 'DELIVERED' | 'FAILED' | 'UNDELIVERED' | 'UNKNOWN' | 'SUPPRESSED';
  twilioSid?: string;
  errorCode?: string;
  retryable?: boolean;
}
export interface NotificationStore {
  claimNext(): Promise<PendingSms | null>;
  submit(notification: PendingSms, operation: (input: PendingSms) => Promise<SmsResult>): Promise<void>;
  reconcile?(sender: SmsSender): Promise<void>;
}

interface DispatchContext {
  sender: string;
  lock: BookingLock;
  store: Store;
  fixturesAllowed: boolean;
  now?: () => Date;
}
const claimLease = 60_000;
const pending = ['PENDING', 'SCHEDULED'] as const;
const finalStates: SmsState[] = ['DELIVERED', 'FAILED', 'UNDELIVERED', 'INVALIDATED', 'SUPPRESSED'];
export const recipientResource = (sender: string, recipient: string) => 'sms:' + digest([sender, recipient]);
const subscription = (sender: string, recipient: string) => ({ sender_recipient: { sender, recipient } });
export const optedOut = (code?: string) => code === 'TWILIO_21610' || code === 'TWILIO_30630';

export function providerResult(status: string, sid: string, code?: string): SmsResult | undefined {
  const states: Record<string, SmsResult['state']> = {
    accepted: 'ACCEPTED', scheduled: 'ACCEPTED', queued: 'ACCEPTED', sending: 'ACCEPTED', sent: 'ACCEPTED',
    delivered: 'DELIVERED', failed: 'FAILED', undelivered: 'UNDELIVERED', canceled: 'FAILED',
  };
  const state = Object.hasOwn(states, status) ? states[status] : undefined;
  if (state) return { state, twilioSid: sid, ...(code ? { errorCode: code } : {}) };
}

async function messageLock(tx: Prisma.TransactionClient, id: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${advisoryKey('sms-message:' + id)}::bigint)`;
}

export class NotificationRepository implements NotificationStore {
  constructor(private db: PrismaClient, private dispatch: DispatchContext) {}
  private now() { return this.dispatch.now?.() ?? new Date(); }

  async claimNext(): Promise<PendingSms | null> {
    const now = this.now(), expired = new Date(+now - claimLease);
    await this.db.smsNotification.updateMany({
      where: { state: 'CLAIMED', dispatchStartedAt: null, claimedAt: { lte: expired } },
      data: { state: 'PENDING', claimedAt: null },
    });
    await this.db.smsNotification.updateMany({
      where: { state: 'CLAIMED', dispatchStartedAt: { lte: expired } },
      data: { state: 'UNKNOWN', errorCode: 'SUBMISSION_OUTCOME_UNKNOWN', completedAt: now },
    });
    const ready: Prisma.SmsNotificationWhereInput = {
      state: { in: [...pending] }, availableAt: { lte: now },
      OR: [
        { eventKey: reminderEvent }, { retellCallId: null }, { fallbackAt: { lte: now } },
        { call: { lifecycleRank: { gte: 2 } } },
      ],
    };
    const row = await this.db.smsNotification.findFirst({
      where: ready, orderBy: [{ availableAt: 'asc' }, { id: 'asc' }], select: { id: true, recipient: true, body: true },
    });
    if (!row) return null;
    const claimed = await this.db.smsNotification.updateMany({ where: { ...ready, id: row.id }, data: { state: 'CLAIMED', claimedAt: now } });
    return claimed.count === 1 ? row : null;
  }

  async submit(notification: PendingSms, operation: (input: PendingSms) => Promise<SmsResult>) {
    const original = await this.db.smsNotification.findUnique({ where: { id: notification.id } });
    if (!original || original.state !== 'CLAIMED') return;
    const config = this.dispatch;
    try {
      await config.lock.withBusinessLock(original.businessId, async (assertBusiness, withRelatedLock) => {
        await withRelatedLock(recipientResource(config.sender, original.recipient), async assertRecipient => {
          const row = await this.db.smsNotification.findFirst({
            where: { id: original.id, state: 'CLAIMED', claimedAt: original.claimedAt, dispatchStartedAt: null },
            include: { appointment: true, followUp: { select: { status: true } } },
          });
          if (!row) return;
          const now = this.now();
          const [business, suppression, publication] = await Promise.all([
            config.store.business(row.businessId),
            this.db.smsSenderSuppression.findUnique({ where: subscription(config.sender, row.recipient) }),
            this.db.business.findUnique({ where: { id: row.businessId }, select: { activeConfiguration: { select: { approvedAt: true } } } }),
          ]);
          const policy = business?.publication?.communications;
          let reason: string | undefined;
          if (suppression?.blocked) reason = 'SENDER_OPTED_OUT';
          else if (!business || !policy || (!config.fixturesAllowed && (business.isSampleData || business.publication?.fixture))) reason = 'CAPABILITY_UNAVAILABLE';
          else if (row.followUp) {
            const approvedAt = publication?.activeConfiguration?.approvedAt;
            if (!policy.staffFollowUp || !policy.staffDestinations.includes(row.recipient)
              || ['CANCELLED', 'COMPLETED'].includes(row.followUp.status)
              || (suppression && (!approvedAt || approvedAt <= suppression.consentAfter))) reason = 'STAFF_DESTINATION_UNAVAILABLE';
          } else if (row.appointment) {
            const a = row.appointment;
            const reminder = row.eventKey === reminderEvent;
            const cancelled = row.eventKey === 'appointment-cancelled';
            if (a.revision !== row.appointmentRevision || (cancelled ? a.status !== 'CANCELLED' : a.status !== 'CONFIRMED')
              || (!cancelled && a.startTime <= now)) reason = 'APPOINTMENT_CHANGED';
            else if (!(reminder ? policy.reminders : policy.smsUpdates)) reason = 'CAPABILITY_UNAVAILABLE';
            else if (!await customerSmsAllowed(this.db, row.businessId, row.recipient,
              reminder ? reminderPurpose(a.id) : updatePurpose, suppression?.consentAfter)) reason = 'CONSENT_MISSING';
            else if (await this.db.appointmentAction.findFirst({
              where: { businessId: a.businessId, appointmentId: a.id, state: { in: ['EXECUTING', 'UNCERTAIN', 'REVIEW'] }, evidence: { not: null } },
              select: { id: true },
            })) {
              await this.release(row.id, row.claimedAt, 30_000);
              return;
            }
          } else reason = 'NOTIFICATION_TARGET_MISSING';
          assertBusiness();
          assertRecipient();
          if (reason) {
            await this.complete(row.id, { state: 'SUPPRESSED', errorCode: reason });
            return;
          }
          const submissionId = randomUUID();
          const started = await this.db.smsNotification.updateMany({
            where: { id: row.id, state: 'CLAIMED', claimedAt: row.claimedAt, dispatchStartedAt: null },
            data: { submissionId, dispatchStartedAt: now, sender: config.sender, attempts: { increment: 1 } },
          });
          if (!started.count) return;
          assertBusiness();
          assertRecipient();
          const result = await operation({ ...notification, submissionId });
          if (optedOut(result.errorCode)) await this.suppressSender(config.sender, row.recipient, now, null);
          await this.complete(row.id, result);
        });
      });
    } catch (error) {
      await this.release(original.id, original.claimedAt, 5_000);
      throw error;
    }
  }

  private async release(id: string, claimedAt: Date | null, delay: number) {
    await this.db.smsNotification.updateMany({
      where: { id, claimedAt, state: 'CLAIMED', dispatchStartedAt: null },
      data: { state: 'PENDING', availableAt: new Date(+this.now() + delay), claimedAt: null },
    });
  }

  private async complete(id: string, result: SmsResult) {
    const { retryable, ...saved } = result;
    await this.db.$transaction(async tx => {
      await messageLock(tx, id);
      const row = await tx.smsNotification.findUnique({ where: { id } });
      if (!row || finalStates.includes(row.state) || (row.twilioSid && saved.twilioSid && row.twilioSid !== saved.twilioSid)) return;
      if (retryable && row.state === 'CLAIMED' && !row.twilioSid && row.attempts < 3) {
        await tx.smsNotification.update({ where: { id }, data: {
          state: 'PENDING', availableAt: new Date(+this.now() + (row.attempts < 2 ? 60_000 : 300_000)),
          claimedAt: null, dispatchStartedAt: null, submissionId: null, errorCode: saved.errorCode,
        } });
      } else if (row.state !== 'ACCEPTED' || !['FAILED', 'UNKNOWN'].includes(saved.state) || saved.twilioSid) {
        await tx.smsNotification.update({ where: { id }, data: { ...saved, errorCode: saved.errorCode ?? null, completedAt: this.now() } });
      }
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
      await this.dispatch.lock.withLock(recipientResource(sender, recipient),
        () => this.suppressSender(sender, recipient, this.now(), null, undefined, dispatchStartedAt ?? undefined));
    }
  }

  async reconcile(sender: SmsSender) {
    if (!sender.readMessage) return;
    const rows = await this.db.smsNotification.findMany({
      where: { state: { in: ['ACCEPTED', 'UNKNOWN'] }, twilioSid: { not: null }, completedAt: { lte: new Date(+this.now() - 900_000) } },
      orderBy: { completedAt: 'asc' }, take: 2, select: { id: true, sender: true, recipient: true, twilioSid: true },
    });
    for (const row of rows) {
      try {
        const message = await sender.readMessage(row.twilioSid!);
        if (message.sid !== row.twilioSid || message.from !== row.sender || message.to !== row.recipient) continue;
        const code = message.errorCode ? 'TWILIO_' + message.errorCode : undefined;
        await this.providerCallback(undefined, message.sid, message.status, code);
      } catch { /* Keep the last known state for the next reconciliation. */ }
      finally {
        await this.db.smsNotification.updateMany({
          where: { id: row.id, state: { in: ['ACCEPTED', 'UNKNOWN'] } }, data: { completedAt: this.now() },
        });
      }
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
      await tx.smsNotification.updateMany({
        where: { recipient, OR: [{ sender }, { sender: null }], state: { in: [...queuedSms] }, dispatchStartedAt: null },
        data: { state: 'SUPPRESSED', errorCode: 'SENDER_OPTED_OUT', completedAt: now },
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
