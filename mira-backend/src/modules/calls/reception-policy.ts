import { DateTime } from 'luxon';
import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { Business, CallContext } from '../../types/domain.js';
import { AppError, invalid } from '../../utils/errors.js';
import { confirmed, digest } from '../appointments/verification.js';

export const callIntents = ['customer_service', 'existing_customer', 'new_service_inquiry', 'appointment',
  'supplier_or_partner', 'unsolicited_marketing', 'complaint', 'human_assistance', 'safety_concern', 'unknown'] as const;
const legitimate = new Set<string>(['customer_service', 'existing_customer', 'new_service_inquiry', 'appointment',
  'supplier_or_partner', 'complaint']);
const solicitation = 'unsolicited_marketing';
export const routineIntents = ['customer_service', 'existing_customer', 'new_service_inquiry', 'appointment',
  'supplier_or_partner', 'unknown'] as const;
const routinePrefix = 'routine:';
const liveRecords = { NOT: { requestId: { startsWith: routinePrefix } } };
export const classificationInput = z.strictObject({
  request_id: z.string().trim().min(1).max(128).refine(id => !id.startsWith(routinePrefix)),
  intents: z.array(z.enum(callIntents)).min(1).max(callIntents.length),
});
export const optOutInput = z.strictObject({
  purpose: z.enum(['all', 'appointment_updates', 'reminders']).default('all'),
  authorization: z.uuid().optional(),
});
export const classificationOutcome = z.strictObject({
  status: z.enum(['classified', 'classification_needs_confirmation', 'marketing_redirect', 'marketing_decline', 'stale_action']),
  intents: z.array(z.enum(callIntents)).optional(),
  question: z.string().nullable().optional(),
  marketing_email: z.email().optional(),
  safety_guidance: z.string().optional(),
});
export const optOutOutcome = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('opted_out'), purpose: optOutInput.shape.purpose }),
  z.strictObject({ status: z.literal('confirmation_required'), question: z.string() }),
  z.strictObject({ status: z.literal('verification_required') }),
]);
export const transferOutcome = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('transfer_available'), destination: z.e164() }),
  z.strictObject({ status: z.literal('transfer_unavailable'), staff_followup: z.boolean() }),
]);
export const callPolicyOutcome = z.union([classificationOutcome, transferOutcome]);
type Binding = { businessId: string; callLogId: string };

export async function recordRoutineIntents(db: PrismaClient, binding: Binding, proposalId: string,
  input: readonly (typeof routineIntents)[number][], assertHeld: () => void) {
  const requestId = routinePrefix + digest(proposalId);
  const intents = [...new Set(input)].sort();
  const fingerprint = digest(intents);
  const prior = await db.callClassification.findFirst({ where: { ...binding, requestId } });
  if (prior) {
    if (prior.fingerprint !== fingerprint) throw invalid('Reuse the routine intents supplied for this proposal.');
    return;
  }
  const latest = await db.callClassification.findFirst({ where: binding, orderBy: { position: 'desc' } });
  assertHeld();
  await db.callClassification.create({ data: {
    ...binding, requestId, fingerprint, intents, position: (latest?.position ?? 0) + 1, applied: false,
  } });
}

export function effectiveClassification(db: PrismaClient, binding: Binding) {
  return db.callClassification.findFirst({ where: { ...binding, ...liveRecords, applied: true }, orderBy: { position: 'desc' } });
}
export async function assertCustomerActionsAllowed(db: PrismaClient, binding: Binding) {
  if ((await effectiveClassification(db, binding))?.intents.includes(solicitation)) {
    throw new AppError('SOLICITATION_RESTRICTED', 'Customer actions are unavailable for confirmed solicitation.', 409);
  }
}

export async function logClassification(db: PrismaClient, business: Business, context: CallContext, binding: Binding,
  input: z.output<typeof classificationInput>, assertHeld: () => void) {
  const intents = [...new Set(input.intents)].sort();
  const safety = intents.includes('safety_concern')
    ? { safety_guidance: 'If you are in immediate danger, move to safety if you can and contact your local emergency services now.' }
    : {};
  const requestedSolicitation = intents.includes(solicitation);
  // An apparent customer intent takes precedence over an ambiguous mixed sales label.
  const proposed = requestedSolicitation && intents.some(intent => legitimate.has(intent))
    ? [...new Set([...intents.filter(intent => intent !== solicitation), 'unknown'])].sort() : intents;
  const isSolicitation = proposed.includes(solicitation);
  const current = await effectiveClassification(db, binding);
  const blocked = current?.intents.includes(solicitation) ?? false;
  const latest = await db.callClassification.findFirst({ where: { ...binding, ...liveRecords }, orderBy: { position: 'desc' } });
  const prior = await db.callClassification.findFirst({ where: { ...binding, requestId: input.request_id } });
  const fp = digest(intents), turns = context.turns;
  if (prior && fp !== prior.fingerprint) throw invalid('Use a new request ID when correcting call intent.');
  const decision = (effective: string[]) => {
    if (!effective.includes(solicitation)) return { status: 'classified', intents: effective, ...safety };
    const policy = business.publication?.communications;
    const marketingEmail = policy?.marketingRedirection ? business.publication?.marketingEmail : undefined;
    return { status: marketingEmail ? 'marketing_redirect' : 'marketing_decline', intents: effective,
      ...(marketingEmail ? { marketing_email: marketingEmail } : {}), ...safety };
  };
  if (prior && (prior.applied || prior.id !== latest?.id)) return decision(current?.intents ?? ['unknown']);
  if (blocked && !isSolicitation && !proposed.some(intent => legitimate.has(intent))) return decision(current!.intents);
  const question = isSolicitation && !blocked ? `Are you calling to sell or promote something to ${business.name} without an invitation?`
    : blocked && !isSolicitation ? `Are you now calling to buy a service or get help with an existing relationship with ${business.name}?` : null;
  if (question && !turns) return { status: 'classification_needs_confirmation', question, intents: current?.intents ?? ['unknown'], ...safety };
  assertHeld();
  if (!prior) {
    const lastPosition = await db.callClassification.findFirst({ where: binding, orderBy: { position: 'desc' }, select: { position: true } });
    await db.callClassification.create({ data: {
      ...binding, requestId: input.request_id, fingerprint: fp, intents: proposed,
      position: (lastPosition?.position ?? 0) + 1, applied: !question, question,
      turnCount: question ? turns!.length : null, transcriptDigest: question ? digest(turns) : null,
    } });
    if (!question) return decision(proposed);
  } else if (prior.question && prior.turnCount !== null && prior.transcriptDigest
    && confirmed(turns, prior.question, prior.turnCount, prior.transcriptDigest)) {
    await db.callClassification.update({ where: { id: prior.id }, data: { applied: true, evidence: digest([fp, turns]) } });
    return decision(proposed);
  }
  return { status: 'classification_needs_confirmation', question, intents: current?.intents ?? ['unknown'], ...safety };
}

export async function approvedTransferDestination(db: PrismaClient, business: Business, context: CallContext, now: Date) {
  const settings = business.publication?.communications;
  if (!settings?.transfer || !settings.transferPhone || !context.inboundPhone) return;
  const local = DateTime.fromJSDate(now, { zone: business.timezone });
  const time = local.toFormat('HH:mm');
  if (!business.operatingHours[String(local.weekday)]?.some(({ open, close }) => open <= time && time < close)) return;
  const approved = await db.transferApproval.findUnique({ where: { businessId: business.id } });
  if (!approved || approved.agentId !== context.agentId || approved.publicationRevision !== business.publication?.revision
    || approved.destination !== settings.transferPhone) return;
  if (!await db.businessPhoneNumber.findUnique({ where: { number: approved.destination } })) return approved.destination;
}

export async function transferRoute(db: PrismaClient, business: Business, context: CallContext, binding: Binding, requestId: string, now: Date) {
  const unavailable = { status: 'transfer_unavailable', staff_followup: business.publication?.communications?.staffFollowUp ?? false };
  const latest = await db.callClassification.findFirst({
    where: { ...binding, ...liveRecords }, orderBy: { position: 'desc' },
  });
  if (!latest?.applied || latest.requestId !== requestId || !latest.intents.includes('human_assistance')
    || latest.intents.includes(solicitation)) return unavailable;
  const safety = await db.callClassification.findFirst({
    where: { ...binding, ...liveRecords, applied: true, intents: { has: 'safety_concern' } }, select: { id: true },
  });
  if (safety) return unavailable;
  const destination = await approvedTransferDestination(db, business, context, now);
  return destination ? { status: 'transfer_available', destination } : unavailable;
}
