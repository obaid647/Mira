import type { Appointment, Prisma } from '../../generated/prisma/client.js';
import type { CallContext } from '../../types/domain.js';
import type { ImportedConfiguration } from '../configuration/workbook.js';
import { confirmed, digest } from '../appointments/verification.js';
import { bookingSms } from './booking-sms.js';

export const updatePurpose = 'appointment_updates';
export const reminderPurpose = (appointmentId: string) => 'reminder:' + appointmentId;
export const reminderEvent = 'appointment-reminder';
export const queuedSms = ['PENDING', 'SCHEDULED', 'CLAIMED'] as const;
export type ConsentPurpose = 'appointment_updates' | 'reminders';
export interface ConsentQuestion { purpose: ConsentPurpose; question: string }

export function confirmedWithSms(
  turns: CallContext['turns'], question: string, count: number, prefix: string, questions: ConsentQuestion[]
) {
  if (!turns || turns.length < count + 2 || digest(turns.slice(0, count)) !== prefix) return;
  const actionTurn = turns.length - 2;
  if (!confirmed(turns, question, actionTurn, digest(turns.slice(0, actionTurn)))) return;
  const accepted: ConsentPurpose[] = [];
  let index = count;
  for (const prompt of questions) {
    if (index >= actionTurn || turns[index]?.role !== 'agent' || turns[index]?.content.trim() !== prompt.question) continue;
    const answer = turns[index + 1];
    if (answer?.role !== 'user' || index + 1 >= actionTurn) return;
    if (confirmed(turns.slice(0, index + 2), prompt.question, index, digest(turns.slice(0, index)))) accepted.push(prompt.purpose);
    index += 2;
  }
  if (index === actionTurn) return accepted;
}

export function latestConsent(tx: Prisma.TransactionClient, businessId: string, recipient: string, purpose: string) {
  return tx.smsConsent.findFirst({
    where: { businessId, recipient, purpose },
    orderBy: [{ recordedAt: 'desc' }, { granted: 'asc' }, { id: 'desc' }],
  });
}

export async function customerSmsAllowed(
  tx: Prisma.TransactionClient, businessId: string, recipient: string, purpose: string, consentAfter?: Date
) {
  const [grant, withdrawal, reminderWithdrawal] = await Promise.all([
    latestConsent(tx, businessId, recipient, purpose),
    latestConsent(tx, businessId, recipient, 'all'),
    purpose.startsWith('reminder:') ? latestConsent(tx, businessId, recipient, 'reminders') : null,
  ]);
  return !!grant?.granted && (!consentAfter || grant.recordedAt > consentAfter)
    && (!withdrawal || grant.recordedAt > withdrawal.recordedAt)
    && (!reminderWithdrawal || grant.recordedAt > reminderWithdrawal.recordedAt);
}

type Event = 'booking-confirmation' | 'appointment-rescheduled' | 'appointment-cancelled';
export async function queueAppointmentSms(
  tx: Prisma.TransactionClient, appointment: Appointment, eventKey: Event, callId: string | null,
  actionId: string, now: Date, grants: ConsentPurpose[] = [], evidenceAt = now,
) {
  const { businessId, id: appointmentId, revision: appointmentRevision } = appointment;
  const [business, customer, attempt, service] = await Promise.all([
    tx.business.findUniqueOrThrow({ where: { id: businessId }, include: {
      activeConfiguration: { select: { approvedAt: true, configuration: true } },
    } }),
    tx.customer.findUniqueOrThrow({ where: { id_businessId: { id: appointment.customerId, businessId } } }),
    tx.bookingAttempt.findUniqueOrThrow({ where: { businessId_bookingRequestId: { businessId, bookingRequestId: appointment.bookingRequestId } } }),
    tx.service.findUniqueOrThrow({ where: { id_businessId: { id: appointment.serviceId, businessId } } }),
  ]);
  const publication = business.activeConfiguration;
  if (!publication?.approvedAt) return;
  const policy = (publication.configuration as unknown as ImportedConfiguration).business;
  const recipient = customer.phoneNumber;
  const reminder = reminderPurpose(appointmentId);
  for (const choice of grants) {
    const purpose = choice === 'reminders' ? reminder : updatePurpose;
    const applicable = choice === 'reminders' ? policy.reminders_enabled : policy.sms_updates_enabled;
    if (!applicable) continue;
    await tx.smsConsent.createMany({ skipDuplicates: true, data: {
      businessId, recipient, purpose, appointmentId: choice === 'reminders' ? appointmentId : null,
      granted: true, recordedAt: evidenceAt, source: 'signed_call', sourceKey: actionId,
    } });
  }
  const target = { businessId, appointmentId, appointmentRevision, recipient, retellCallId: callId };
  const when = new Date(+appointment.startTime - (policy.reminder_lead_minutes ?? 1440) * 60_000);
  const location = (attempt.snapshot as { calendar_location?: string }).calendar_location;
  const body = (event: string) => bookingSms(business, appointment.typeName ?? service.name, appointment.startTime, event, location);
  if (policy.sms_updates_enabled && await customerSmsAllowed(tx, businessId, recipient, updatePurpose)) {
    await tx.smsNotification.createMany({ skipDuplicates: true, data: {
      ...target, eventKey, body: body(eventKey), availableAt: now,
      fallbackAt: callId ? new Date(+now + 600_000) : null,
    } });
  }
  if (appointment.status === 'CONFIRMED' && policy.reminders_enabled && when > now
    && await customerSmsAllowed(tx, businessId, recipient, reminder)) {
    await tx.smsNotification.createMany({ skipDuplicates: true, data: {
      ...target, eventKey: reminderEvent, body: body(reminderEvent), state: 'SCHEDULED', availableAt: when,
    } });
  }
}

export async function withdrawTenantSms(
  tx: Prisma.TransactionClient, businessId: string, recipient: string, purpose: 'all' | ConsentPurpose, sourceKey: string, now: Date
) {
  const receipt = await tx.smsConsent.createMany({ skipDuplicates: true, data: {
    businessId, recipient, purpose, granted: false, recordedAt: now,
    source: 'signed_call', sourceKey,
  } });
  if (receipt.count) {
    await tx.smsNotification.updateMany({
      where: {
        businessId, recipient, appointmentId: { not: null }, state: { in: [...queuedSms] }, dispatchStartedAt: null,
        ...(purpose === 'all' ? {} : { eventKey: purpose === 'reminders' ? reminderEvent : { not: reminderEvent } }),
      },
      data: { state: 'SUPPRESSED', completedAt: now, errorCode: 'CONSENT_WITHDRAWN' },
    });
  }
}
