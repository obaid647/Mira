import type { Prisma, Urgency } from '../../generated/prisma/client.js';
import { upsertCustomer } from '../customers/customer.repository.js';

export async function recordConfirmedLead(tx: Prisma.TransactionClient, input: {
  businessId: string; callLogId: string; retellCallId: string; callbackPhone?: string; customerName?: string;
  serviceLocation?: string; serviceIds: string[]; serviceNames: string[]; description: string;
  reason?: string; estimateId?: string; fingerprint: string; urgency: Urgency; now: Date;
}) {
  const { businessId, callbackPhone, fingerprint } = input;
  const leadRequestId = 'signed:' + input.callLogId + ':' + fingerprint;
  const prior = await tx.lead.findUnique({ where: { businessId_leadRequestId: { businessId, leadRequestId } } });
  if (prior) return prior;
  const customer = callbackPhone && input.customerName ? await upsertCustomer(tx, businessId, input.customerName, callbackPhone) : null;
  const lead = await tx.lead.create({ data: {
    businessId, callLogId: input.callLogId, retellCallId: input.retellCallId, leadRequestId, fingerprint,
    callerNumber: callbackPhone, customerId: customer?.id, serviceRequested: input.serviceNames.join(', ') || input.description,
    notes: input.description, serviceLocation: input.serviceLocation, estimateId: input.estimateId,
    assistanceReason: input.reason, urgency: input.urgency, createdAt: input.now,
  } });
  if (input.serviceIds.length) await tx.leadService.createMany({
    data: input.serviceIds.map(serviceId => ({ businessId, leadId: lead.id, serviceId })),
  });
  return lead;
}
