import { z } from 'zod';
import { DateTime } from 'luxon';
import { hoursSchema } from '../modules/businesses/business.schema.js';
import { callSchema } from '../integrations/retell/retell.adapter.js';
import { retellArguments, type RetellFunction } from '../integrations/retell/retell.schemas.js';
import { webhookPayloadSchema } from '../modules/calls/call.webhook.js';
import { managementPaths, managementSchemas } from './management.openapi.js';
import { businessFacts } from '../modules/businesses/business.service.js';
import { serviceDetailFields } from '../modules/services/service.service.js';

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
const candidate = z.object({ service_id: z.string(), name: z.string(), offered: z.boolean() });
const verificationResponse = z.object({ ...publication, status: z.enum(['supported', 'partial', 'ambiguous', 'unsupported', 'unavailable']),
  matches: z.array(z.object({ service_id: z.string(), name: z.string(), description: z.string(), sources: workbookSources,
    duration_minutes: z.number().int().positive().nullable(), emergency_eligible: z.boolean() })),
  candidates: z.array(candidate), unresolved: z.array(z.object({ query: z.string(), reason: z.enum(['unmatched', 'not_offered', 'ambiguous']) })),
});
const publicContact = { address: z.string().nullable(), phone_number: z.string().nullable(), email: z.string().nullable() };
const factValue = z.union([hoursSchema, z.object(publicContact), z.string(), z.array(z.string()), z.array(z.object({
  appointment_type_id: z.string(), name: z.string(), purpose: z.enum(['direct', 'assessment']),
  location: z.enum(['on_site', 'at_business', 'remote']), duration_minutes: z.number().int(),
}))]).nullable();
const knowledgeResultStatus = z.enum(['verified', 'missing', 'conflict']);
const knowledgeSource = z.object({ question_id: z.string(), section: z.string(), paragraph: z.number().int().positive() });
const coverageStatus = z.enum(['supported', 'unsupported', 'ambiguous']);

export function createOpenApiDocument(now: Date) {
  let exampleDay = DateTime.fromJSDate(now, { zone: 'America/Toronto' }).plus({ days: 1 }).startOf('day');
  while (exampleDay.weekday > 5) exampleDay = exampleDay.plus({ days: 1 });
  const errors = {
    '400': jsonResponse('Error', 'INVALID_REQUEST: malformed JSON or invalid arguments.'),
    '401': jsonResponse('Error', 'UNAUTHORIZED: invalid signature, credential, or tenant routing.'),
    '413': jsonResponse('Error', 'INVALID_REQUEST: JSON body exceeds 1 MB.'),
    '500': jsonResponse('Error', 'The action could not be completed.'),
  };
  const toolErrors = {
    ...errors,
    '404': jsonResponse('Error', 'BUSINESS_NOT_FOUND or SERVICE_NOT_FOUND.'),
    '409': jsonResponse('Error', 'BUSINESS_CONTEXT_REQUIRED or CAPABILITY_UNAVAILABLE. Scheduling or idempotency conflicts can also return 409.'),
    '503': jsonResponse('Error', 'BUSINESS_CONFIGURATION_UNPUBLISHED, BUSINESS_CONFIGURATION_ERROR, CALENDAR_UNAVAILABLE, or BOOKING_RECONCILIATION_REQUIRED.'),
  };
  const callExample = { call_id: 'REPLACE_WITH_CALL_ID', agent_id: 'REPLACE_WITH_AGENT_ID', call_type: 'web_call' };
  const functionOperation = (name: RetellFunction, summary: string, schema: string, response: string, args: object, description: string) => ({
    tags: ['Functions'], operationId: name, summary, description, security: [{ ApiKey: [], RetellSignature: [] }],
    requestBody: { required: true, content: { 'application/json': {
      schema: { type: 'object', required: ['name', 'call', 'args'], properties: {
        name: { const: name }, call: ref('RetellCall'), args: ref(schema),
      } }, example: { name, call: callExample, args },
    } } },
    responses: { '200': jsonResponse(response, 'Request completed successfully.'), ...toolErrors },
  });
  return {
    openapi: '3.1.0',
    info: {
      title: 'Mira API', version: '0.3.0',
      description: [
        'Retell functions require a tenant tools key and a fresh Retell signature over the exact request body. The backend resolves the tenant from the signed agent and called number. Start with get_business_information.',
        'Use IDs from verified service matches. Copy the returned slot start into the appointment request.',
        '**Creating appointments and leads performs real writes.** The backend assigns booking request IDs. Use a stable lead_request_id and the same arguments for retries. Agreed booking confirmation SMS is dispatched after the call.',
      ].join('\n\n'),
    },
    servers: [{ url: '/', description: 'This backend' }],
    tags: [
      { name: 'Health', description: 'Process health and database readiness.' },
      { name: 'Functions', description: 'Retell-signed calls with a tenant tools credential.' },
      { name: 'Webhooks', description: 'Retell-signed events.' },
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
      '/api/retell/get-business-information': { post: functionOperation('get_business_information', 'Get business information',
        'BusinessInput', 'BusinessInformation', {}, 'An empty startup request loads the published context. After startup, select a fact to retrieve that field and its sources.') },
      '/api/retell/get-services': { post: functionOperation('get_services', 'Verify a requested service', 'ServiceInput', 'ServiceVerification',
        { service_query: 'service requested by the caller' }, 'Verifies distinct requests against the published catalogue. Only matches contain verified service IDs.') },
      '/api/retell/get-service-details': { post: functionOperation('get_service_details', 'Get approved service details', 'ServiceDetailsInput', 'ServiceDetails',
        { service_ids: ['REPLACE_WITH_VERIFIED_SERVICE_ID'], field: 'inclusions' }, 'Returns approved details and workbook sources for the requested services.') },
      '/api/retell/search-business-knowledge': { post: functionOperation('search_business_knowledge', 'Find an approved answer', 'KnowledgeSearchInput', 'KnowledgeSearch',
        { question: 'How should I prepare for the visit?' }, 'Matches approved question phrasings and returns answers with DOCX provenance.') },
      '/api/retell/verify-service-area': { post: functionOperation('verify_service_area', 'Verify service area', 'ServiceAreaInput', 'ServiceArea',
        { service_ids: ['REPLACE_WITH_VERIFIED_SERVICE_ID'], country: 'CA', city: 'Example City' }, 'Applies published location rules and issues a five-minute area token for supported scope.') },
      '/api/retell/log-knowledge-gap': { post: functionOperation('log_knowledge_gap', 'Record an unanswered question', 'KnowledgeGapInput', 'KnowledgeGap',
        { question_summary: 'Which payment methods do you accept?', reason: 'missing' }, 'Stores a sanitized summary for operator review. Retries are deduplicated.') },
      '/api/retell/check-availability': { post: functionOperation('check_availability', 'Find available appointment slots', 'AvailabilityInput', 'Availability',
        { service_id: 'REPLACE_WITH_VERIFIED_SERVICE_ID', date: exampleDay.toISODate(), period: 'morning' },
        'Returns up to three available slots for approved direct-booking services.') },
      '/api/retell/create-appointment': { post: functionOperation('create_appointment', 'Create an appointment', 'BookingInput', 'Appointment', {
        service_id: 'REPLACE_WITH_VERIFIED_SERVICE_ID', customer_name: 'Sample Caller', customer_phone: '+15195550123',
        service_address: '123 Example Street', appointment_start: exampleDay.set({ hour: 9 }).toISO(),
        problem_description: 'Customer request', sms_consent: false,
      }, 'Books an approved direct service using an exact available slot. Confirmation SMS requires explicit consent and waits for call completion.') },
      '/api/retell/create-lead': { post: functionOperation('create_lead', 'Save a lead', 'LeadInput', 'Lead',
        { service_requested: 'service request', notes: 'Callback requested', urgency: 'routine', lead_request_id: 'lead:one' },
        'Records a lead for a business with lead capture enabled. Reuse the request ID and arguments when retrying.') },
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
      },
      schemas: {
        ...managementSchemas,
        BusinessInput: inputSchema(retellArguments.get_business_information), ServiceInput: inputSchema(retellArguments.get_services),
        ServiceDetailsInput: inputSchema(retellArguments.get_service_details), KnowledgeSearchInput: inputSchema(retellArguments.search_business_knowledge),
        ServiceAreaInput: inputSchema(retellArguments.verify_service_area), KnowledgeGapInput: inputSchema(retellArguments.log_knowledge_gap),
        AvailabilityInput: inputSchema(retellArguments.check_availability), BookingInput: inputSchema(retellArguments.create_appointment),
        LeadInput: inputSchema(retellArguments.create_lead), RetellCall: inputSchema(callSchema), WebhookInput: inputSchema(webhookPayloadSchema),
        Health: inputSchema(z.object({ success, status: z.literal('ok') })),
        Ready: inputSchema(z.object({ success, status: z.literal('ready') })),
        BusinessInformation: inputSchema(z.union([z.object({
          ...publication, name: z.string(), ...publicContact,
          marketing_email: z.string().nullable(), timezone: z.string(), operating_hours: hoursSchema,
          service_area: z.array(z.string()), current_local_time: z.iso.datetime({ offset: true }),
          capabilities: z.object({
            direct_booking: z.boolean(), lead_capture: z.boolean(), estimates: z.literal(false), knowledge_search: z.boolean(),
            customer_verification: z.literal(false), transfer: z.literal(false), reminders: z.literal(false), service_area_check: z.boolean(),
          }),
          sources: workbookSources,
        }), z.object({ ...publication, fact: z.enum(businessFacts), status: z.enum(['verified', 'missing']), value: factValue, sources: workbookSources })])),
        ServiceVerification: inputSchema(verificationResponse),
        ServiceDetails: inputSchema(z.object({ ...publication, status: z.enum(['verified', 'missing']), details: z.array(z.object({
          service_id: z.string(), name: z.string(), status: z.enum(['verified', 'missing']), sources: workbookSources,
          facts: z.array(z.object({ field: z.enum(serviceDetailFields), value: z.string().nullable() })),
        })) })),
        KnowledgeSearch: inputSchema(z.object({ ...publication, status: z.enum(['verified', 'missing', 'conflict', 'unavailable']),
          results: z.array(z.object({ service_id: z.string().nullable(), status: knowledgeResultStatus, answer: z.string().nullable(), sources: z.array(knowledgeSource) })),
        })),
        ServiceArea: inputSchema(z.object({ ...publication, status: z.enum(['supported', 'unsupported', 'ambiguous', 'unavailable']),
          results: z.array(z.object({ service_id: z.string(), status: coverageStatus,
            missing_fields: z.array(z.enum(['region', 'city', 'postal_code'])), sources: z.array(workbookSource.extend({ area_id: z.string() })) })),
          area_token: z.string().optional(), expires_at: z.iso.datetime().optional(),
        })),
        KnowledgeGap: inputSchema(z.object({ ...publication, status: z.literal('logged') })),
        Availability: inputSchema(z.object({
          ...sample, timezone: z.string(), available_slots: z.array(z.object({ start: z.iso.datetime({ offset: true }), end: z.iso.datetime({ offset: true }) })).max(3),
        })),
        Appointment: inputSchema(z.object({
          ...sample, appointment_id: z.string(), booking_request_id: z.string(), status: z.literal('confirmed'),
          appointment_start: z.iso.datetime({ offset: true }), message: z.string(),
        })),
        Lead: inputSchema(z.object({ success, lead_id: z.string(), status: z.literal('open'), message: z.string() })),
        Error: inputSchema(z.object({ success: z.literal(false), error_code: z.string(), message: z.string(), request_id: z.string() })),
      },
    },
  };
}
