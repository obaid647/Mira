import { z } from 'zod';
import { accessOutcome, availabilityOutcome, writeOutcome } from '../modules/appointments/workflow.schema.js';
import { appointmentVerificationPath } from '../modules/appointments/verification.js';
import { appointmentVerificationConfirmation } from '../modules/appointments/verification.routes.js';
import { retellContract } from '../integrations/retell/appointment-contract.js';
import { hoursSchema } from '../modules/businesses/business.schema.js';
import { callSchema } from '../integrations/retell/retell.adapter.js';
import { retellArguments, type RetellFunction } from '../integrations/retell/retell.schemas.js';
import { webhookPayloadSchema } from '../modules/calls/call.webhook.js';
import { managementPaths, managementSchemas } from './management.openapi.js';
import { businessFacts } from '../modules/businesses/business.service.js';
import { approvedEstimateField, estimateLocationField, estimateResponse } from '../modules/pricing/pricing.schema.js';

const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const jsonResponse = (name: string, description: string) => ({
  description, content: { 'application/json': { schema: ref(name) } },
});
const inputSchema = (schema: z.ZodType) => {
  const { $schema: _dialect, ...json } = z.toJSONSchema(schema, { io: 'input' });
  return json;
};
const success = z.literal(true);
const sample = { success, is_sample_data: z.boolean() };
const publication = { ...sample, configuration_version_id: z.string(), knowledge_version: z.string().nullable() };
const workbookSource = z.object({ sheet: z.string(), row: z.number().int().positive().optional(), key: z.string().optional() });
const workbookSources = z.array(workbookSource);
const publicContact = { address: z.string().nullable(), phone_number: z.string().nullable(), email: z.string().nullable() };
const factValue = z.union([hoursSchema, z.object(publicContact), z.string(), z.array(z.string()), z.array(z.object({
  appointment_type_id: z.string(), name: z.string(), purpose: z.enum(['direct', 'assessment']),
  location: z.enum(['on_site', 'at_business', 'remote']), duration_minutes: z.number().int(),
}))]).nullable();
const serviceChoice = z.object({ service_id: z.string(), name: z.string() });
const knowledgeResultStatus = z.enum(['verified', 'missing', 'conflict']);
const knowledgeSource = z.object({ question_id: z.string(), section: z.string(), paragraph: z.number().int().positive() });

const knowledgeResult = z.object({ ...publication, status: z.enum(['verified', 'missing', 'conflict', 'unavailable']),
  results: z.array(z.object({ service_id: z.string().nullable(), status: knowledgeResultStatus, answer: z.string().nullable(), sources: z.array(knowledgeSource) })),
});
const businessResult = z.union([
  z.object({
    ...publication, name: z.string(), ...publicContact, timezone: z.string(), operating_hours: hoursSchema,
    current_local_time: z.iso.datetime({ offset: true }), services: z.array(serviceChoice.extend({
      estimate_questions: z.array(approvedEstimateField).optional(), estimate_location_fields: z.array(estimateLocationField).optional(),
    })),
    service_count: z.number().int(), services_truncated: z.boolean(),
    capabilities: z.object({
      appointment_booking: z.boolean(), direct_booking: z.boolean(), lead_capture: z.boolean(), estimates: z.boolean(),
      knowledge_search: z.boolean(), customer_verification: z.boolean(), verification_required: z.boolean(), service_area_check: z.boolean(),
    }),
    sources: workbookSources,
  }),
  z.object({ ...publication, fact: z.enum(businessFacts), status: z.enum(['verified', 'missing']), value: factValue, sources: workbookSources }),
  knowledgeResult,
  z.object({
    ...publication, status: z.enum(['supported', 'ambiguous', 'partial', 'unsupported', 'unavailable']),
    matches: z.array(serviceChoice), candidates: z.array(serviceChoice.extend({ offered: z.boolean() })),
    unresolved: z.array(z.object({ query: z.string(), reason: z.string() })),
    coverage: z.object({ status: z.enum(['supported', 'unsupported', 'conflict', 'missing_location', 'unavailable']),
      missing_fields: z.array(z.string()).optional(), sources: workbookSources }).optional(),
    knowledge: knowledgeResult.optional(),
    details: z.object({ status: z.enum(['verified', 'missing']), results: z.array(serviceChoice.extend({
      status: z.enum(['verified', 'missing']), facts: z.array(z.object({ field: z.string(), value: z.string().nullable() })),
      sources: workbookSources,
    })) }).optional(),
    estimate_questions: z.array(z.object({ service_id: z.string(), fields: z.array(approvedEstimateField),
      estimate_location_fields: z.array(estimateLocationField) })).optional(),
  }),
]);

export function createOpenApiDocument(now: Date) {
  const errors = {
    '400': jsonResponse('Error', 'INVALID_REQUEST: malformed JSON or invalid arguments.'),
    '401': jsonResponse('Error', 'UNAUTHORIZED: invalid signature, credential, or tenant routing.'),
    '413': jsonResponse('Error', 'INVALID_REQUEST: JSON body exceeds 1 MB.'),
    '500': jsonResponse('Error', 'The action could not be completed.'),
  };
  const toolErrors = {
    ...errors,
    '404': jsonResponse('Error', 'BUSINESS_NOT_FOUND or SERVICE_NOT_FOUND.'),
    '409': jsonResponse('Error', 'BUSINESS_CONTEXT_REQUIRED, CAPABILITY_UNAVAILABLE, or IDEMPOTENCY_CONFLICT.'),
    '503': jsonResponse('Error', 'Business configuration, pricing or calendar is unavailable, or booking reconciliation is required.'),
  };
  const callExample = { call_id: 'REPLACE_WITH_CALL_ID', agent_id: 'REPLACE_WITH_AGENT_ID', call_type: 'web_call' };
  const functionOperation = (name: RetellFunction, summary: string, schema: string, response: string, args: object, description: string) => ({
    tags: ['Functions'], operationId: name, summary, description, security: [{ ApiKey: [], RetellSignature: [] }],
    requestBody: { required: true, content: { 'application/json': {
      schema: { type: 'object', required: ['name', 'call', 'args'], properties: {
        name: { const: name }, call: ref('RetellCall'), args: ref(schema),
      } }, example: { name, call: callExample, args },
    } } },
    responses: { '200': jsonResponse(response, 'Business outcome. Use the returned status to determine whether the action succeeded.'), ...toolErrors },
  });
  return {
    openapi: '3.1.0',
    info: {
      title: 'Mira API', version: '0.6.0',
      description: [
        'Retell functions require a tenant tools key and a fresh Retell signature over the exact request body. The backend resolves the tenant from the signed agent and called number. Start with get_business_information.',
        'Use the published service IDs or one service query. Submit an ordinary write once the caller’s intent and the required details are clear.',
        'Retry an estimate or write with the same request identifier and identical arguments. SMS is used only for customer verification.',
      ].join('\n\n'),
    },
    servers: [{ url: '/', description: 'This backend' }],
    tags: [
      { name: 'Health', description: 'Process health and database readiness.' },
      { name: 'Functions', description: 'Retell-signed calls with a tenant tools credential.' },
      { name: 'Customer verification', description: 'Private browser confirmation from an appointment verification text.' },
      { name: 'Webhooks', description: 'Signed provider events.' },
    ],
    paths: {
      ...managementPaths,
      '/health': { get: {
        tags: ['Health'], operationId: 'health', summary: 'Check process health', security: [],
        responses: { '200': jsonResponse('Health', 'Process is running.') },
      } },
      '/ready': { get: {
        tags: ['Health'], operationId: 'ready', summary: 'Check database readiness', security: [],
        responses: { '200': jsonResponse('Ready', 'Database is reachable.'), '503': jsonResponse('Error', 'Database is unreachable.') },
      } },
      [appointmentVerificationPath]: {
        get: {
          tags: ['Customer verification'], operationId: 'appointmentVerificationPage', security: [],
          summary: 'Show the confirmation page',
          description: 'The browser reads the private challenge ID and token from the SMS URL fragment. Opening the page leaves verification pending until the customer explicitly confirms.',
          responses: { '200': { description: 'Confirmation page', content: { 'text/html': { schema: { type: 'string' } } } },
            '404': jsonResponse('Error', 'Appointment verification is disabled.') },
        },
        post: {
          tags: ['Customer verification'], operationId: 'confirmAppointmentVerification', security: [],
          summary: 'Confirm and consume a private SMS link',
          requestBody: { required: true, content: { 'application/json': { schema: inputSchema(appointmentVerificationConfirmation) } } },
          responses: {
            '200': { description: 'Verification confirmed', content: { 'application/json': { schema: inputSchema(z.object({ verified: z.literal(true) })) } } },
            '400': { description: 'Verification unavailable or malformed request', content: { 'application/json': { schema: { oneOf: [
              inputSchema(z.object({ verified: z.literal(false) })), ref('Error'),
            ] } } } },
            '404': jsonResponse('Error', 'Appointment verification is disabled.'),
          },
        },
      },
      ...Object.entries(retellContract).reduce<Record<string, unknown>>((paths, [key, spec]) => {
        const name = key as RetellFunction;
        const response = {
          get_business_information: 'BusinessInformation', calculate_estimate: 'Estimate',
          check_availability: 'AvailabilityOutcome', access_appointments: 'AppointmentAccessOutcome',
          create_appointment: 'WriteOutcome', reschedule_appointment: 'WriteOutcome',
          cancel_appointment: 'WriteOutcome', create_lead: 'WriteOutcome',
        }[name];
        paths['/api/retell/' + name.replaceAll('_', '-')] = {
          post: functionOperation(name, name.replaceAll('_', ' '), name + 'Input', response, spec.example, spec.description),
        };
        return paths;
      }, {}),
      ...Object.fromEntries(['inbound', 'status'].map(action => ['/api/webhooks/twilio/' + action, { post: {
        tags: ['Webhooks'], operationId: 'twilioSms' + action, summary: action === 'inbound' ? 'Receive a sender opt-out or opt-in' : 'Track SMS provider delivery',
        security: [{ TwilioSignature: [] }],
        ...(action === 'status' ? { parameters: [{ name: 'submission', in: 'query', schema: { type: 'string', format: 'uuid' } }] } : {}),
        requestBody: { required: true, content: { 'application/x-www-form-urlencoded': { schema: {
          type: 'object', required: ['AccountSid', 'MessageSid', ...(action === 'inbound' ? ['From', 'To'] : ['MessageStatus'])],
          additionalProperties: { type: 'string' },
        } } } },
        responses: { '200': { description: 'Provider event acknowledged.' }, ...errors },
      } }])),
      '/api/webhooks/retell': { post: {
        tags: ['Webhooks'], operationId: 'retellWebhook', summary: 'Receive a signed Retell call event',
        description: 'Requires a genuine signature for the exact JSON body. The agent and inbound number must map to the same business.',
        security: [{ RetellSignature: [] }],
        requestBody: { required: true, content: { 'application/json': { schema: ref('WebhookInput'), example: {
          event: 'call_ended', call: { ...callExample, call_status: 'ended' },
        } } } },
        responses: { '204': { description: 'Event acknowledged.' }, ...errors },
      } },
    },
    components: {
      securitySchemes: {
        ApiKey: { type: 'apiKey', in: 'header', name: 'x-api-key', description: 'Revocable tenant credential scoped to tools or calendar management.' },
        OperatorKey: { type: 'apiKey', in: 'header', name: 'x-operator-key', description: 'Provisioning and calendar administration credential.' },
        RetellSignature: { type: 'apiKey', in: 'header', name: 'x-retell-signature', description: 'Fresh Retell signature for the exact request body.' },
        TwilioSignature: { type: 'apiKey', in: 'header', name: 'x-twilio-signature', description: 'Twilio signature over the public URL and form parameters.' },
      },
      schemas: {
        ...managementSchemas,
        ...Object.fromEntries(Object.entries(retellArguments).map(([name, schema]) => [name + 'Input', inputSchema(schema)])),
        Estimate: inputSchema(estimateResponse),
        AvailabilityOutcome: inputSchema(availabilityOutcome),
        AppointmentAccessOutcome: inputSchema(accessOutcome),
        WriteOutcome: inputSchema(writeOutcome),
        RetellCall: inputSchema(callSchema), WebhookInput: inputSchema(webhookPayloadSchema),
        Health: inputSchema(z.object({ success, status: z.literal('ok') })),
        Ready: inputSchema(z.object({ success, status: z.literal('ready') })),
        BusinessInformation: inputSchema(businessResult),
        Error: inputSchema(z.object({ success: z.literal(false), error_code: z.string(), message: z.string(), request_id: z.string() })),
      },
    },
  };
}
