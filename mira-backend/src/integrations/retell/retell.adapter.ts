import { Retell } from 'retell-sdk';
import { z } from 'zod';
import type { Request } from 'express';
import type { Env } from '../../config/env.js';
import type { Business, CallContext, Store } from '../../types/domain.js';
import { AppError, invalid } from '../../utils/errors.js';
import { optionalCaller } from '../../utils/phone.js';
import { authorize, type AuthenticatedRequest, unauthorized } from '../../middleware/auth.js';
import { contextRequired } from '../../modules/configuration/configuration.policy.js';
import { retellArguments, type RetellFunction } from './retell.schemas.js';

export type RawRequest = Request & { rawBody?: Buffer };
export const callSchema = z.object({ call_id: z.string().min(1).max(200), agent_id: z.string().min(1).max(200), from_number: z.string().max(50).optional(), to_number: z.string().max(50).optional(), call_type: z.enum(['phone_call', 'web_call']).optional(), direction: z.enum(['inbound', 'outbound']).optional() });
export async function resolveCallBusiness(store: Store, call: z.infer<typeof callSchema>) {
  const inbound = call.call_type === 'phone_call' || !!call.to_number;
  if (inbound && (call.direction === 'outbound' || !call.to_number)) throw unauthorized();
  const [business, routedId] = await Promise.all([
    store.businessByAgent(call.agent_id),
    call.to_number ? store.businessIdByNumber(call.to_number) : null,
  ]);
  if (!business || (inbound && routedId !== business.id)) throw unauthorized();
  return business;
}
const envelopeSchema = z.object({ name: z.string(), args: z.record(z.string(), z.unknown()), call: callSchema });
export async function verifySignature(req: RawRequest, env: Env): Promise<void> {
  const signature = req.get('x-retell-signature');
  const timestamp = /^v=(\d+),d=([a-f0-9]+)$/i.exec(signature ?? '')?.[1];
  if (!env.RETELL_API_KEY || !signature || !req.rawBody || !timestamp || Math.abs(Date.now() - Number(timestamp)) > 300000
    || !await Retell.verify(req.rawBody.toString('utf8'), env.RETELL_API_KEY, signature)) throw new AppError('UNAUTHORIZED', 'Unauthorized request.', 401);
}
export async function adaptFunction<Name extends RetellFunction>(req: RawRequest, name: Name, env: Env, store: Store):
  Promise<{ args: z.output<(typeof retellArguments)[Name]>; context: CallContext; business: Business }> {
  await verifySignature(req, env);
  const envelope = envelopeSchema.parse(req.body);
  if (envelope.name !== name) throw invalid('The requested function does not match the endpoint.');
  const business = await resolveCallBusiness(store, envelope.call);
  authorize((req as AuthenticatedRequest).principal, business.id, 'tools');
  if (Object.hasOwn(envelope.args, 'business_id')) throw invalid('Business identity is assigned from the signed call.');
  const publication = business.publication;
  if (name !== 'record_sms_opt_out'
    && (!publication || (env.CONFIGURATION_ENVIRONMENT !== 'sandbox' && (publication.fixture || business.isSampleData)))) {
    throw new AppError('BUSINESS_CONFIGURATION_UNPUBLISHED', 'Business information is currently unavailable.', 503);
  }
  const args = retellArguments[name].parse(envelope.args) as z.output<(typeof retellArguments)[Name]>;
  const transcript = z.array(z.object({ role: z.enum(['agent','user']), content: z.string().max(12000) })).max(1200).safeParse(req.body.call?.transcript_object);
  const context = { turns: transcript.success ? transcript.data : undefined, callId: envelope.call.call_id, agentId: envelope.call.agent_id,
    callerNumber: optionalCaller(envelope.call.from_number),
    inboundPhone: envelope.call.call_type !== 'web_call' && !!envelope.call.to_number,
    configurationVersionId: publication?.versionId, publicationRevision: publication?.revision };
  const startup = name === 'get_business_information' && !Object.keys(args).length;
  if (!startup && name !== 'get_action_status' && name !== 'record_sms_opt_out' && !await store.callContext(business.id, context)) throw contextRequired();
  return { args, context, business };
}
