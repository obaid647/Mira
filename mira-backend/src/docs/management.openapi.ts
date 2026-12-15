import { z } from 'zod';
import { businessCreateSchema, businessUpdateSchema, serviceCreateSchema, serviceUpdateSchema, routingSchema, credentialSchema } from '../modules/businesses/operator.schema.js';

const body = (name: string) => ({ required: true, content: { 'application/json': { schema: { $ref: `#/components/schemas/${name}` } } } });
const business = { name: 'businessId', in: 'path', required: true, schema: { type: 'string' } };
const operator = [{ OperatorKey: [] }], management = [{ OperatorKey: [] }, { ApiKey: [] }];
function operation(summary: string, security: object[], schema?: string, parameters: object[] = [business], status = '200') {
  return { summary, tags: ['Management'], security, parameters, ...(schema ? { requestBody: body(schema) } : {}), responses: {
    [status]: { description: 'Operation completed. Credentials return their secret only on creation; connection responses never contain tokens.' },
    '400': { description: 'Invalid input or expired OAuth state.' }, '401': { description: 'Invalid credential, permission or tenant.' },
    '404': { description: 'Resource not found.' }, '409': { description: 'CONFIGURATION_MANAGED_BY_IMPORT, conflicting assignment, unresolved booking, or stale connection.' }, '503': { description: 'Provider unavailable or Google revocation pending.' },
  } };
}
const root = '/api/operator/businesses', calendar = '/api/businesses/{businessId}/google-calendar';
const followup = { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } };
const query = (name: string, required = false) => ({ name, in: 'query', required, schema: { type: 'string' } });
export const managementPaths = {
  [root]: { get: operation('List businesses', operator, undefined, []), post: operation('Provision a business', operator, 'BusinessCreate', [], '201') },
  [root + '/{businessId}']: { get: operation('Retrieve business configuration and services', operator), patch: operation('Update business configuration', operator, 'BusinessUpdate') },
  [root + '/{businessId}/services']: { post: operation('Create a service', operator, 'ServiceCreate', [business], '201') },
  [root + '/{businessId}/services/{serviceId}']: { patch: operation('Update or deactivate a service', operator, 'ServiceUpdate', [business, { name: 'serviceId', in: 'path', required: true, schema: { type: 'string' } }]) },
  [root + '/{businessId}/retell-routing']: { put: operation('Assign a unique agent and inbound numbers', operator, 'RetellRouting') },
  [root + '/{businessId}/transfer-approval']: { put: operation('Attest successful staging transfer for the current publication', operator, 'TransferApproval', [business], '204'),
    delete: operation('Revoke transfer approval', operator, undefined, [business], '204') },
  '/api/operator/follow-ups': { get: operation('List staff requests by business and status', operator, undefined,
    [query('business_id'), query('status'), query('before'), query('limit')]) },
  '/api/operator/follow-ups/{id}': { get: operation('Inspect a staff request and its notification outcomes', operator, undefined, [followup, query('business_id', true)]),
    patch: operation('Advance or cancel a staff request', operator, 'FollowUpUpdate', [followup]) },
  '/api/operator/notifications': { get: operation('Review SMS outcomes, including failed and unknown submissions', operator, undefined,
    [query('business_id'), query('follow_up_id'), query('state'), query('before'), query('limit')]) },
  [root + '/{businessId}/api-keys']: { post: operation('Issue a business credential; secret returned once', operator, 'CredentialCreate', [business], '201'), get: operation('List credential metadata', operator) },
  [root + '/{businessId}/api-keys/{credentialId}']: { delete: operation('Revoke one credential and its pending OAuth links', operator, undefined, [business, { name: 'credentialId', in: 'path', required: true, schema: { type: 'string' } }], '204') },
  [calendar]: { get: operation('Get sanitized connection status', management), delete: operation('Disconnect and revoke Google access; retry on revocation pending', management) },
  [calendar + '/connect']: { post: operation('Create a ten-minute single-use OAuth authorization URL', management) },
  [calendar + '/calendars']: { get: operation('List writable calendars', management, undefined, [business, { name: 'page_token', in: 'query', required: false, schema: { type: 'string' } }]) },
  [calendar + '/calendar']: { put: operation('Select a writable calendar exclusively for this business', management, 'CalendarSelection') },
  '/api/oauth/google/callback': { get: operation('Complete OAuth using single-use state; no API key in URL', [], undefined, [{ name: 'state', in: 'query', required: true, schema: { type: 'string' } }, { name: 'code', in: 'query', required: false, schema: { type: 'string' } }, { name: 'error', in: 'query', required: false, schema: { type: 'string' } }]) },
};
export const managementSchemas = Object.fromEntries(Object.entries({ BusinessCreate: businessCreateSchema, BusinessUpdate: businessUpdateSchema, ServiceCreate: serviceCreateSchema, ServiceUpdate: serviceUpdateSchema, RetellRouting: routingSchema, CredentialCreate: credentialSchema, CalendarSelection: z.object({ calendar_id: z.string().min(1).max(1024) }).strict(),
  FollowUpUpdate: z.strictObject({ business_id: z.string(), status: z.enum(['PENDING', 'ACKNOWLEDGED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED']) }),
  TransferApproval: z.strictObject({ agentId: z.string(), destination: z.string(), publicationRevision: z.number().int().positive(), stagingTestPassed: z.literal(true) }),
}).map(([name, schema]) => {
  const { $schema, ...json } = z.toJSONSchema(schema, { io: 'input' }); return [name, json];
}));
