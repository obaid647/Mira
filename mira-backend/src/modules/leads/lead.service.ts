import type { CallContext, LeadInput, Store } from '../../types/domain.js';
import { requireBusiness } from '../businesses/business.service.js';
import { fingerprint } from '../../utils/identity.js';
import { requireCurrentConfiguration } from '../configuration/configuration.policy.js';
export async function createLead(store: Store, input: LeadInput, context?: CallContext) {
  const business = await requireBusiness(store, input.business_id);
  requireCurrentConfiguration(business, context?.configurationVersionId, context?.publicationRevision);
  const normalized = { ...input, ...(input.caller_number ?? context?.callerNumber ? { caller_number: input.caller_number ?? context?.callerNumber } : {}) };
  const lead = await store.createLead(normalized, fingerprint(normalized), context,
    !context?.configurationVersionId || business.publication?.leadCapture === true);
  return { success: true, lead_id: lead.id, status: 'open', message: 'Your message has been recorded for follow-up.' };
}
