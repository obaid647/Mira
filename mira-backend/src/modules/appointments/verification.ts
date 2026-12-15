import { createHash, createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { CallContext } from '../../types/domain.js';
import type { SmsSender } from '../../integrations/twilio/sms.service.js';
import type { Outcome } from './workflow.schema.js';

type Turns = NonNullable<CallContext['turns']>;
export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const canonicalSpeech = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[.,?!]/g, '').replace(/\s+/g, ' ').trim();
export function confirmed(turns: Turns | undefined, question: string, count: number, prefix: string) {
  if (!turns || turns.length !== count + 2 || digest(turns.slice(0, count)) !== prefix) return false;
  const prompt = turns[count]!, answer = turns[count + 1]!;
  return prompt.role === 'agent' && canonicalSpeech(prompt.content) === canonicalSpeech(question)
    && answer.role === 'user' && !/[?\u2026]/.test(answer.content) && /^(yes|yes please|yes i confirm|i confirm|please confirm)$/.test(canonicalSpeech(answer.content));
}

// Implementations must obtain the code outside the agent transcript, tools and recordings.
// The deployed Retell integration has no qualifying capture channel.
export interface PrivateCapture {
  readCode(callId: string, challengeId: string): Promise<string | undefined>;
}
export class AppointmentVerification {
  constructor(private db: PrismaClient, private now: () => Date, private secret?: string,
    private sender?: SmsSender, private capture?: PrivateCapture,
    private dispatch?: (businessId: string, recipient: string, consentAt: Date,
      send: () => ReturnType<SmsSender['sendSms']>) => Promise<boolean>) { }
  private mac(parts: string[]) { return createHmac('sha256', this.secret!).update(JSON.stringify(parts)).digest('hex'); }
  async start(businessId: string, callLogId: string, phone: string, context: CallContext): Promise<Outcome> {
    if (!this.capture || !this.sender || !this.secret) return { status: 'staff_review_required' };
    const turns = context.turns;
    const question = 'May I send a verification text to the number ending in ' + phone.slice(-4) + '?';
    if (!turns || turns.length < 2 || !confirmed(turns, question, turns.length - 2, digest(turns.slice(0, -2)))) return { status: 'missing_information', reason: question };
    const now = this.now(), phoneDigest = this.mac(['phone', businessId, phone]);
    const base = { businessId, createdAt: { gt: new Date(+now - 3600000) } };
    const recent = { businessId, OR: [{ callLogId }, { phoneDigest }], createdAt: { gt: new Date(+now - 60000) } };
    const limited = await this.db.appointmentVerification.findFirst({ where: recent })
      || await this.db.appointmentVerification.count({ where: { ...base, callLogId } }) >= 5
      || await this.db.appointmentVerification.count({ where: { ...base, phoneDigest } }) >= 5
      || await this.db.appointmentVerification.count({ where: base }) >= 100;
    const id = randomUUID(), neutral = { status: 'verification_started' as const, challenge_id: id };
    if (limited) return neutral;
    const customer = await this.db.customer.findUnique({ where: { businessId_phoneNumber: { businessId, phoneNumber: phone } } });
    const code = randomInt(0, 1000000).toString().padStart(6, '0');
    await this.db.$transaction([
      this.db.appointmentVerification.updateMany({ where: { businessId, OR: [{ callLogId }, { phoneDigest }] }, data: { codeDigest: null } }),
      this.db.appointmentVerification.updateMany({ where: { businessId, callLogId }, data: { authorization: null, authorizedUntil: null } }),
      this.db.appointmentVerification.create({
        data: {
          id,
          businessId,
          callLogId,
          phoneDigest,
          consentDigest: digest([id, phoneDigest, turns.slice(-2)]),
          customerId: customer?.id,
          codeDigest: this.mac([id, 'sending', code]),
          createdAt: now,
          expiresAt: new Date(+now + 300000)
        }
      }),
    ]);
    // Return independently of provider latency. A crash before submission leaves an unusable challenge.
    if (customer) void this.deliver(id, businessId, customer.phoneNumber, code, now);
    return neutral;
  }
  private async deliver(id: string, businessId: string, phone: string, code: string, consentAt: Date) {
    try {
      const send = () => this.sender!.sendSms({ to: phone, body: 'Your appointment verification code is ' + code + '. It expires in five minutes.' });
      if (this.dispatch) {
        if (!await this.dispatch(businessId, phone, consentAt, send)) return;
      } else await send();
      await this.db.appointmentVerification.updateMany({
        where: { id, businessId, codeDigest: this.mac([id, 'sending', code]), expiresAt: { gt: this.now() } },
        data: { codeDigest: this.mac([id, code]) }
      });
    } catch { /* Only a confirmed delivery submission activates the verifier. */ }
  }
  async verify(businessId: string, callLogId: string, callId: string, id: string): Promise<Outcome> {
    if (!this.capture || !this.secret) return { status: 'staff_review_required' };
    const row = await this.db.appointmentVerification.findFirst({ where: { id, businessId, callLogId } });
    const invalid = { status: 'invalid_verification' as const };
    if (!row?.codeDigest || row.expiresAt <= this.now() || row.attempts >= 5) return invalid;
    const code = await this.capture.readCode(callId, id);
    const correct = !!code && /^\d{6}$/.test(code) && timingSafeEqual(Buffer.from(row.codeDigest, 'hex'), Buffer.from(this.mac([id, code]), 'hex'));
    const authorization = randomUUID(), until = new Date(+this.now() + 600000);
    const valid = correct && !!row.customerId;
    const saved = await this.db.appointmentVerification.updateMany({
      where: {
        id, businessId, callLogId, attempts: row.attempts, codeDigest: row.codeDigest,
        expiresAt: { gt: this.now() }
      },
      data: {
        attempts: { increment: 1 },
        ...(valid ? { codeDigest: null, authorization, authorizedUntil: until, scopes: ['lookup', 'create', 'reschedule', 'cancel'] } : {})
      }
    });
    return saved.count === 1 && valid ? { status: 'verified', authorization, expires_at: until.toISOString() } : invalid;
  }
}

