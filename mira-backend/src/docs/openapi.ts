import { z } from 'zod';
import { appointmentTools, outcome } from '../modules/appointments/workflow.schema.js';
import { appointmentVerificationPath } from '../modules/appointments/verification.js';
import { appointmentVerificationConfirmation } from '../modules/appointments/verification.routes.js';
import { appointmentContract, communicationsContract } from '../integrations/retell/appointment-contract.js';
import { classificationOutcome, optOutOutcome, transferOutcome } from '../modules/calls/reception-policy.js';
import { hoursSchema } from '../modules/businesses/business.schema.js';
import { callSchema } from '../integrations/retell/retell.adapter.js';
import { retellArguments, type RetellFunction } from '../integrations/retell/retell.schemas.js';
import { webhookPayloadSchema } from '../modules/calls/call.webhook.js';
import { managementPaths, managementSchemas } from './management.openapi.js';
import { businessFacts } from '../modules/businesses/business.service.js';
import { serviceDetailFields } from '../modules/services/service.service.js';
import { estimateResponse, requirementsResponse } from '../modules/pricing/pricing.schema.js';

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
    responses: { '200': jsonResponse(response, 'Request completed successfully.'), ...toolErrors },
  });
  return {
    openapi: '3.1.0',
    info: {
      title: 'Mira API', version: '0.5.0',
      description: [
        'Retell functions require a tenant tools key and a fresh Retell signature over the exact request body. The backend resolves the tenant from the signed agent and called number. Start with get_business_information.',
        'Use IDs from verified service matches. Select an opaque slot and prepare the exact action before requesting confirmation.',
        '**Calculating an estimate and creating appointments or leads perform real writes.** Reuse the same estimate_request_id or lead_request_id and arguments on retry. The backend assigns booking request IDs. Agreed booking confirmation SMS is dispatched after the call.',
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
      '/api/retell/get-business-information': { post: functionOperation('get_business_information', 'Get business information',
        'BusinessInput', 'BusinessInformation', {}, 'An empty startup request loads the published context. After startup, select a fact to retrieve that field and its sources.') },
      '/api/retell/get-services': { post: functionOperation('get_services', 'Verify a requested service', 'ServiceInput', 'ServiceVerification',
        { service_query: 'service requested by the caller' }, 'Verifies distinct requests against the published catalogue. Only matches contain verified service IDs.') },
      '/api/retell/get-service-details': { post: functionOperation('get_service_details', 'Get approved service details', 'ServiceDetailsInput', 'ServiceDetails',
        { service_ids: ['REPLACE_WITH_VERIFIED_SERVICE_ID'], field: 'inclusions' }, 'Returns approved details and workbook sources for the requested services.') },
      '/api/retell/search-business-knowledge': { post: functionOperation('search_business_knowledge', 'Find an approved answer', 'KnowledgeSearchInput', 'KnowledgeSearch',
        { question: 'How should I prepare for the visit?' }, 'Matches approved question phrasings and returns answers with DOCX provenance.') },
      '/api/retell/verify-service-area': { post: functionOperation('verify_service_area', 'Verify service area', 'ServiceAreaInput', 'ServiceArea',
        { service_ids: ['REPLACE_WITH_VERIFIED_SERVICE_ID'], country: 'CA', city: 'Example City' }, 'Applies published location rules and issues a five-minute area token for supported scope. Canadian regions accept province or territory names and standard two-letter codes.') },
      '/api/retell/log-knowledge-gap': { post: functionOperation('log_knowledge_gap', 'Record an unanswered question', 'KnowledgeGapInput', 'KnowledgeGap',
        { question_summary: 'Which payment methods do you accept?', reason: 'missing' }, 'Stores a sanitized summary for operator review. Retries are deduplicated.') },
      '/api/retell/get-pricing-requirements': { post: functionOperation('get_pricing_requirements', 'Get approved pricing requirements',
        'PricingRequirementsInput', 'PricingRequirements', { service_query: 'service requested by the caller', service_ids: ['VERIFIED_SERVICE_ID'] },
        'Use the complete supported scope returned by get_services. Collect the approved fields using the returned questions and units. A context is issued only when the entire scope is eligible.') },
      '/api/retell/calculate-estimate': { post: functionOperation('calculate_estimate', 'Calculate a preliminary, non-binding estimate',
        'CalculateEstimateInput', 'Estimate', { pricing_context_id: '00000000-0000-4000-8000-000000000001', service_ids: ['VERIFIED_SERVICE_ID'],
          estimate_request_id: 'estimate:1', inputs: [{ service_id: 'VERIFIED_SERVICE_ID', fields: [{ field_id: 'quantity', value: '1.5', unit: 'hour' }] }] },
        'Only an estimated status includes a range. State its tax status and assumptions. Every range is preliminary, based on details supplied, subject to change and requires staff review before becoming an official quote. Reuse the request ID and arguments for a retry.') },
      ...Object.fromEntries(Object.entries(appointmentContract).map(([name,spec])=>[
        '/api/retell/'+name.replaceAll('_','-'),{post:functionOperation(name as RetellFunction,name.replaceAll('_',' '),name+'Input','AppointmentOutcome',spec.example,spec.description)},
      ])),
      ...Object.fromEntries(Object.entries(communicationsContract).map(([name, spec]) => [
        '/api/retell/' + name.replaceAll('_', '-'), { post: functionOperation(name as RetellFunction, name.replaceAll('_', ' '),
          name + 'Input', name === 'log_call_classification' ? 'ClassificationOutcome' : name === 'record_sms_opt_out' ? 'SmsOptOutOutcome' : 'AppointmentOutcome',
          spec.example, spec.description) },
      ])),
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
        BusinessInput: inputSchema(retellArguments.get_business_information), ServiceInput: inputSchema(retellArguments.get_services),
        ServiceDetailsInput: inputSchema(retellArguments.get_service_details), KnowledgeSearchInput: inputSchema(retellArguments.search_business_knowledge),
        ServiceAreaInput: inputSchema(retellArguments.verify_service_area), KnowledgeGapInput: inputSchema(retellArguments.log_knowledge_gap),
        PricingRequirementsInput: inputSchema(retellArguments.get_pricing_requirements),
        CalculateEstimateInput: inputSchema(retellArguments.calculate_estimate),
        PricingRequirements: inputSchema(requirementsResponse), Estimate: inputSchema(estimateResponse),
        ...Object.fromEntries(Object.entries(appointmentTools).map(([name,schema])=>[name+'Input',inputSchema(schema)])),
        AppointmentOutcome:inputSchema(outcome),
        ...Object.fromEntries(Object.keys(communicationsContract).map(name => [name + 'Input', inputSchema(retellArguments[name as keyof typeof communicationsContract])])),
        ClassificationOutcome: inputSchema(classificationOutcome),
        SmsOptOutOutcome: inputSchema(optOutOutcome),
        RetellCall: inputSchema(callSchema), WebhookInput: inputSchema(webhookPayloadSchema),
        Health: inputSchema(z.object({ success, status: z.literal('ok') })),
        Ready: inputSchema(z.object({ success, status: z.literal('ready') })),
        BusinessInformation: inputSchema(z.union([z.object({
          ...publication, name: z.string(), ...publicContact,
          marketing_email: z.null(), staff_term: z.string().nullable(), timezone: z.string(), operating_hours: hoursSchema,
          service_area: z.array(z.string()), current_local_time: z.iso.datetime({ offset: true }),
          capabilities: z.object({
            appointment_booking: z.boolean(), direct_booking: z.boolean(), lead_capture: z.boolean(), estimates: z.boolean(), knowledge_search: z.boolean(),
            customer_verification: z.boolean(), transfer: z.boolean(), reminders: z.boolean(), service_area_check: z.boolean(),
            sms_updates: z.boolean(), staff_followup: z.boolean(), marketing_redirection: z.boolean(),
          }),
          sources: workbookSources,
        }), z.object({ ...publication, fact: z.enum(businessFacts), status: z.enum(['verified', 'missing']), value: factValue, sources: workbookSources }),
          transferOutcome])),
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
        Error: inputSchema(z.object({ success: z.literal(false), error_code: z.string(), message: z.string(), request_id: z.string() })),
      },
    },
  };
}
