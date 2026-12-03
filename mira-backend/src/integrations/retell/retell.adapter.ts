import { Retell } from 'retell-sdk';
import { z } from 'zod';
import type { Request } from 'express';
import type { Env } from '../../config/env.js';
import type { CallContext, Store } from '../../types/domain.js';
import { AppError, invalid } from '../../utils/errors.js';
import { optionalCaller } from '../../utils/phone.js';
import { authorize, type AuthenticatedRequest, unauthorized } from '../../middleware/auth.js';

export type RawRequest = Request & { rawBody?: Buffer };
export const callSchema = z.object({ call_id: z.string().min(1).max(200), agent_id: z.string().min(1).max(200), from_number: z.string().max(50).optional(), to_number: z.string().max(50).optional(), call_type: z.enum(['phone_call', 'web_call']).optional(), direction: z.enum(['inbound', 'outbound']).optional() });
export async function resolveCallBusiness(store: Store, call: z.infer<typeof callSchema>) {
  const business = await store.businessByAgent(call.agent_id);
  if (!business) throw unauthorized();
  if (call.call_type === 'phone_call' || call.to_number) {
    if (call.direction === 'outbound' || !call.to_number) throw unauthorized();
    const routed = await store.businessByNumber(call.to_number);
    if (!routed || routed.id !== business.id) throw unauthorized();
  }
  return business;
}
const envelopeSchema = z.object({ name: z.string(), args: z.record(z.string(), z.unknown()), call: callSchema });
export async function verifySignature(req: RawRequest, env: Env): Promise<void> {
  const signature = req.get('x-retell-signature');
  const timestamp = /^v=(\d+),d=([a-f0-9]+)$/i.exec(signature ?? '')?.[1];
  if (!env.RETELL_API_KEY || !signature || !req.rawBody || !timestamp || Math.abs(Date.now() - Number(timestamp)) > 300000
    || !await Retell.verify(req.rawBody.toString('utf8'), env.RETELL_API_KEY, signature)) throw new AppError('UNAUTHORIZED', 'Unauthorized request.', 401);
}
export async function adaptFunction(req: RawRequest, name: string, env: Env, store: Store): Promise<{ args: unknown; context?: CallContext }> {
  const body: unknown = req.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalid();
  const wrapped = 'args' in body || 'call' in body || 'name' in body;
  if (wrapped || req.get('x-retell-signature')) await verifySignature(req, env);
  if (!wrapped && req.get('x-retell-signature')) throw invalid('Signed Retell tools require the name, call, and args envelope.');
  let args: unknown = body;
  let context: CallContext | undefined;
  if (wrapped) {
    const envelope = envelopeSchema.parse(body);
    if (envelope.name !== name) throw invalid('The requested function does not match the endpoint.');
    const business = await resolveCallBusiness(store, envelope.call);
    authorize((req as AuthenticatedRequest).principal, business.id, 'tools');
    if (envelope.args.business_id !== business.id) throw unauthorized();
    args = envelope.args;
    context = { callId: envelope.call.call_id, agentId: envelope.call.agent_id, callerNumber: optionalCaller(envelope.call.from_number) };
    const ready = await store.callContext(business.id, context);
    if (name !== 'get_business_information' && !ready) throw new AppError('BUSINESS_CONTEXT_REQUIRED', 'Retrieve business information before continuing.', 409);
  } else {
    authorize((req as AuthenticatedRequest).principal, 'business_id' in body ? body.business_id : undefined, 'tools');
  }
  if (name === 'create_appointment' && req.get('x-retell-signature') && !context) {
    throw invalid('Booking calls require the signed name, call, and args envelope.');
  }
  return { args, context };
}
