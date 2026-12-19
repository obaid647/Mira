import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { CallContext } from '../../types/domain.js';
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

export const appointmentVerificationPath = '/appointment-verification';
const linkLifetimeMs = 5 * 60_000;
const grantLifetimeMs = 10 * 60_000;
const linkPrefix = 'link:';
const pendingPrefix = 'pending:';
type LinkConfiguration = {
  secret: string;
  origin: string;
  send(businessId: string, recipient: string, consentAt: Date, body: string): Promise<boolean>;
  reportFailure(): void;
};

export class AppointmentVerification {
  constructor(private db: PrismaClient, private now: () => Date, private configuration?: LinkConfiguration) { }
  get available() { return !!this.configuration; }
  private mac(parts: string[]) { return createHmac('sha256', this.configuration!.secret).update(JSON.stringify(parts)).digest('hex'); }

  async start(businessId: string, callLogId: string, phone: string, context: CallContext): Promise<Outcome> {
    if (!this.configuration) return { status: 'staff_review_required' };
    const turns = context.turns;
    const question = 'May I send a verification text to the number ending in ' + phone.slice(-4) + '?';
    if (!turns || turns.length < 2 || !confirmed(turns, question, turns.length - 2, digest(turns.slice(0, -2)))) return { status: 'missing_information', reason: question };
    const now = this.now(), phoneDigest = this.mac(['phone', businessId, phone]);
    const consentDigest = this.mac(['link-consent', businessId, callLogId, phoneDigest, digest(turns)]);
    const prior = await this.db.appointmentVerification.findFirst({
      where: { businessId, callLogId, phoneDigest, consentDigest }, select: { id: true },
    });
    if (prior) return { status: 'verification_started', challenge_id: prior.id };

    const base = { businessId, createdAt: { gt: new Date(+now - 3600000) } };
    const recent = { businessId, OR: [{ callLogId }, { phoneDigest }], createdAt: { gt: new Date(+now - 60000) } };
    const limited = await this.db.appointmentVerification.findFirst({ where: recent, select: { id: true } })
      || await this.db.appointmentVerification.count({ where: { ...base, callLogId } }) >= 5
      || await this.db.appointmentVerification.count({ where: { ...base, phoneDigest } }) >= 5
      || await this.db.appointmentVerification.count({ where: base }) >= 100;
    const id = randomUUID(), neutral = { status: 'verification_started' as const, challenge_id: id };
    if (limited) return neutral;
    const customer = await this.db.customer.findUnique({
      where: { businessId_phoneNumber: { businessId, phoneNumber: phone } }, select: { id: true, phoneNumber: true },
    });
    const token = randomBytes(32).toString('base64url');
    const linkDigest = this.mac(['appointment-link', businessId, callLogId, id, token]);
    await this.db.$transaction([
      this.db.appointmentVerification.updateMany({ where: { businessId, OR: [{ callLogId }, { phoneDigest }] }, data: { codeDigest: null } }),
      this.db.appointmentVerification.updateMany({ where: { businessId, callLogId }, data: { authorization: null, authorizedUntil: null } }),
      this.db.appointmentVerification.create({
        data: {
          id, businessId, callLogId, phoneDigest, consentDigest, customerId: customer?.id,
          codeDigest: customer ? pendingPrefix + linkDigest : null,
          createdAt: now, expiresAt: new Date(+now + linkLifetimeMs),
        }
      }),
    ]);
    // Dispatch outside the tool response. An interrupted submission leaves an inactive link.
    if (customer) {
      const url = new URL(appointmentVerificationPath, this.configuration.origin);
      url.hash = id + '.' + token;
      void this.deliver(id, businessId, callLogId, customer.phoneNumber, url.href, linkDigest, now);
    }
    return neutral;
  }

  private async deliver(id: string, businessId: string, callLogId: string, phone: string, link: string, linkDigest: string, consentAt: Date) {
    try {
      const accepted = await this.configuration!.send(businessId, phone, consentAt,
        `Confirm appointment verification for your current call. Link expires in 5 minutes. ${link}`);
      if (!accepted) return;
      await this.db.appointmentVerification.updateMany({
        where: { id, businessId, callLogId, codeDigest: pendingPrefix + linkDigest, expiresAt: { gt: this.now() } },
        data: { codeDigest: linkPrefix + linkDigest },
      });
    } catch { this.configuration!.reportFailure(); }
  }

  async complete(id: string, token: string) {
    if (!this.configuration) return false;
    const now = this.now();
    const eligible = { id, customerId: { not: null }, call: { lifecycleRank: { lt: 2 } }, expiresAt: { gt: now } };
    const row = await this.db.appointmentVerification.findFirst({
      where: { ...eligible, codeDigest: { startsWith: linkPrefix }, attempts: { lt: 5 } },
      select: { businessId: true, callLogId: true, codeDigest: true, attempts: true },
    });
    if (!row?.codeDigest) return false;
    const expected = Buffer.from(this.mac(['appointment-link', row.businessId, row.callLogId, id, token]), 'hex');
    const actual = Buffer.from(row.codeDigest.slice(linkPrefix.length), 'hex');
    const valid = actual.length === expected.length && timingSafeEqual(actual, expected);
    const confirmedAt = this.now();
    const saved = await this.db.appointmentVerification.updateMany({
      where: {
        ...eligible, businessId: row.businessId, callLogId: row.callLogId,
        attempts: { lt: 5 }, codeDigest: row.codeDigest, expiresAt: { gt: confirmedAt },
      },
      data: valid ? {
        codeDigest: null, authorization: randomUUID(), authorizedUntil: new Date(+confirmedAt + grantLifetimeMs),
        scopes: ['lookup', 'create', 'reschedule', 'cancel'],
      } : { attempts: { increment: 1 } },
    });
    return valid && saved.count === 1;
  }

  async verify(businessId: string, callLogId: string, id: string): Promise<Outcome> {
    if (!this.configuration) return { status: 'staff_review_required' };
    const row = await this.db.appointmentVerification.findFirst({
      where: { id, businessId, callLogId, customerId: { not: null }, authorizedUntil: { gt: this.now() },
        authorization: { not: null }, call: { lifecycleRank: { lt: 2 } } },
      select: { authorization: true, authorizedUntil: true },
    });
    if (!row?.authorization || !row.authorizedUntil) return { status: 'invalid_verification' };
    return { status: 'verified', authorization: row.authorization, expires_at: row.authorizedUntil.toISOString() };
  }
}

