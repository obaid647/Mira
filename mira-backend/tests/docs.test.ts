import { describe, expect, it } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { retellArguments } from '../src/integrations/retell/retell.schemas.js';
import { FakeCalendar, MemoryLock, MemoryStore, now, signedTool, testEnv } from './helpers.js';

function setup(production = false) {
  const env = { ...testEnv(), ...(production ? { NODE_ENV: 'production' as const, DATABASE_SSL: true } : {}) };
  const store = new MemoryStore(), calendar = new FakeCalendar();
  const app = createApp({ env, store, calendar, lock: new MemoryLock(), logger: createLogger('silent'), now });
  return { app, env, store, calendar };
}

describe('Interactive API documentation', () => {
  it.each([false, true])('serves public docs and local assets (production=%s)', async production => {
    const { app, env } = setup(production);
    const redirect = await request(app).get('/docs');
    expect(redirect.status).toBe(301);
    expect(redirect.headers.location).toBe('/docs/');
    const page = await request(app).get('/docs/');
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.text).toContain('Mira API Docs');
    expect(page.text).not.toContain(env.API_KEY);
    expect(page.headers['content-security-policy']).toContain("script-src 'self'");
    expect(page.headers['content-security-policy']).not.toContain('upgrade-insecure-requests');
    for (const path of ['swagger-ui.css', 'swagger-ui-bundle.js', 'swagger-ui-standalone-preset.js', 'swagger-ui-init.js']) {
      const asset = await request(app).get(`/docs/${path}`);
      expect(asset.status, path).toBe(200);
      expect(asset.headers['content-type']).toMatch(/javascript|css/);
    }
    const init = await request(app).get('/docs/swagger-ui-init.js');
    expect(init.text).toContain('"url": "/openapi.json"');
    expect(init.text).toContain('"persistAuthorization": false');
    expect(init.text).toContain('"validatorUrl": null');
    expect(init.text).not.toContain(env.API_KEY);
    const health = await request(app).get('/health');
    expect(health.headers['content-security-policy']).toContain('upgrade-insecure-requests');
    expect((await request(app).get('/openapi.json')).status).toBe(200);
  });

  it('documents all API operations with resolving references and the correct authentication', async () => {
    const { app, env } = setup();
    const { body: spec } = await request(app).get('/openapi.json');
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.servers).toEqual([{ url: '/', description: 'This backend' }]);
    expect(Object.keys(spec.paths)).toEqual(expect.arrayContaining([
      '/health', '/ready', '/api/retell/get-business-information', '/api/retell/calculate-estimate',
      '/api/retell/check-availability', '/api/retell/access-appointments', '/api/retell/create-appointment',
      '/api/retell/reschedule-appointment', '/api/retell/cancel-appointment', '/api/retell/create-lead', '/api/webhooks/retell',
    ]));
    const verifyRefs = (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      for (const [key, child] of Object.entries(value)) {
        if (key === '$ref') {
          expect(child).toMatch(/^#\//);
          const target = String(child).slice(2).split('/').reduce((node, segment) => node?.[segment], spec);
          expect(target, String(child)).toBeDefined();
        } else verifyRefs(child);
      }
    };
    verifyRefs(spec);
    expect(spec.components.securitySchemes.ApiKey).toMatchObject({ type: 'apiKey', in: 'header', name: 'x-api-key' });
    expect(spec.components.securitySchemes.RetellSignature.name).toBe('x-retell-signature');
    for (const [path, item] of Object.entries(spec.paths)) {
      const operation = item as { get?: { security: object[] }; post?: { security: object[] } };
      if (path.startsWith('/api/retell/')) expect(operation.post?.security).toEqual([{ ApiKey: [], RetellSignature: [] }]);
      else if (path === '/api/webhooks/retell') expect(operation.post?.security).toEqual([{ RetellSignature: [] }]);
      else if (path.startsWith('/api/webhooks/twilio/')) expect(operation.post?.security).toEqual([{ TwilioSignature: [] }]);
      else if (path === '/health' || path === '/ready' || path === '/api/oauth/google/callback') expect(operation.get?.security).toEqual([]);
    }
    const serialized = JSON.stringify(spec);
    for (const secret of [env.API_KEY, env.RETELL_API_KEY!, env.DATABASE_URL]) expect(serialized).not.toContain(secret);
  });

  it('retains runtime validation constraints and input defaults in request schemas', async () => {
    const { app } = setup();
    const { body: { components: { schemas } } } = await request(app).get('/openapi.json');
    const booking = schemas.create_appointmentInput;
    expect(booking.additionalProperties).toBe(false);
    expect(booking.required).toEqual(['request_id', 'slot_id', 'customer_name', 'customer_phone']);
    expect(booking.properties.slot_id.format).toBe('uuid');
    expect(booking.properties.customer_phone).toMatchObject({type:'string',minLength:1,maxLength:40});
    expect(booking.properties.customer_name.maxLength).toBe(120);
    expect(booking.properties).not.toHaveProperty('sms_consent');
    expect(booking.properties).not.toHaveProperty('business_id');
    const availability = schemas.check_availabilityInput;
    expect(availability.properties.period).toMatchObject({ enum: ['morning', 'afternoon', 'evening', 'any'], default: 'any' });
    for (const field of ['preferred_time', 'time_from', 'time_to']) {
      expect(availability.required ?? []).not.toContain(field);
      expect(availability.properties[field]).toMatchObject({ type: 'string', minLength: 5, maxLength: 5, pattern: expect.any(String) });
    }
    expect(schemas.calculate_estimateInput.properties).not.toHaveProperty('pricing_context_id');
    expect(schemas.calculate_estimateInput.properties.inputs.items.properties.fields.items.additionalProperties).toBe(false);
  });

  it('executes signed requests from the documented envelopes', async () => {
    const { app, env, calendar } = setup();
    const { body: spec } = await request(app).get('/openapi.json');
    const example = (path: string) => spec.paths['/api/retell/' + path].post.requestBody.content['application/json'].example;
    const send = (path: string, overrides: object = {}) => {
      const { name, args } = example(path);
      return signedTool(app, name, { ...args, ...overrides });
    };
    for (const name of Object.keys(retellArguments)) {
      const path = name.replaceAll('_', '-');
      await request(app).post('/api/retell/' + path).set('x-api-key', env.API_KEY).send(example(path)).expect(401);
    }
    expect(calendar.inserts).toBe(0);
    await send('get-business-information').expect(200);
    const matched = await signedTool(app, 'get_business_information', {
      service_query: 'pipe repair', detail_field: 'inclusions',
    }).expect(200);
    expect(matched.body.details.results[0].facts[0].field).toBe('inclusions');
    await signedTool(app, 'get_business_information', { service_ids: [matched.body.matches[0].service_id] }).expect(200)
      .expect(({ body }) => expect(body.status).toBe('supported'));
    await signedTool(app, 'get_business_information', { question: 'Do you offer a warranty?' }).expect(200);
    await send('create-appointment', { appointment_start: now().toISOString() }).expect(400);
    expect(calendar.inserts).toBe(0);
    await send('create-appointment').expect(503);
    await request(app).post('/api/webhooks/retell').set('x-api-key', env.API_KEY).send({ event: 'call_ended' }).expect(401);
  });

  it.each([
    { preferred_time: '9:00' },
    { preferred_time: '10:00\n' },
    { preferred_time: '10 AM' },
    { time_from: '24:00' },
    { time_to: '11:60' },
    { time_from: '14:00', time_to: '11:00' },
    { period: 'morning', time_from: '12:00' },
    { period: 'afternoon', time_to: '11:59' },
  ])('rejects invalid time constraints in signed availability requests %j', async preference => {
    const { app } = setup();
    const response = await signedTool(app, 'check_availability', { service_query: 'pipe repair', ...preference }).expect(400);
    expect(response.body.error_code).toBe('INVALID_REQUEST');
  });

  it('documents empty startup arguments and does not expose tenant identifiers', async () => {
    const { app } = setup();
    const { body: spec } = await request(app).get('/openapi.json');
    const startup = spec.paths['/api/retell/get-business-information'].post.requestBody.content['application/json'].example;
    expect(startup.args).toEqual({});
    expect(JSON.stringify(spec)).not.toContain('demo-business');
  });

  it('registers exactly the canonical Retell contract and rejects retired signed endpoints', async () => {
    const { app } = setup();
    const expected = ['get_business_information', 'calculate_estimate', 'check_availability', 'access_appointments',
      'create_appointment', 'reschedule_appointment', 'cancel_appointment', 'create_lead'].sort();
    const { body: spec } = await request(app).get('/openapi.json');
    const ops = Object.entries(spec.paths).filter(([path]) => path.startsWith('/api/retell/')).map(([, operation]) =>
      (operation as { post: { operationId: string } }).post.operationId).sort();
    expect(ops).toEqual(expected);
    expect(Object.keys(retellArguments).sort()).toEqual(expected);
    const files = await readdir(new URL('../docs/retell-functions/', import.meta.url));
    expect(files.sort()).toEqual(expected.map(name => name + '.json'));
    for (const retired of ['get_services', 'get_service_details', 'verify_service_area', 'get_pricing_requirements',
      'log_knowledge_gap', 'start_appointment_verification', 'verify_appointment_customer', 'lookup_appointment',
      'resolve_service_request', 'search_business_knowledge', 'prepare_action', 'commit_action', 'get_action_status',
      'handle_call_policy', 'record_sms_opt_out', 'request_crew_followup', 'log_call_classification']) {
      await signedTool(app, retired).expect(404);
    }
  });

  it('keeps generated Retell definitions aligned with the signed API contract', async () => {
    const { app } = setup();
    const { body: spec } = await request(app).get('/openapi.json');
    for (const name of Object.keys(retellArguments)) {
      const operation = spec.paths['/api/retell/' + name.replaceAll('_', '-')].post;
      const input = operation.requestBody.content['application/json'].schema.properties.args.$ref.split('/').at(-1);
      const { properties, required, additionalProperties } = spec.components.schemas[input];
      const definition = JSON.parse(await readFile(new URL('../docs/retell-functions/' + name + '.json', import.meta.url), 'utf8'));
      expect(definition.type, name).toBe('object');
      expect(definition.description, name).toBe(operation.description);
      expect(definition.required, name).toEqual(required);
      expect(definition.additionalProperties, name).toEqual(additionalProperties);
      const parameters = Object.fromEntries(Object.entries(definition.properties).map(([key, property]) => {
        const { description: _description, ...schema } = property as Record<string, unknown>;
        return [key, schema];
      }));
      const expected = properties;
      expect(parameters, name).toEqual(expected);
    }
  });

  it('documents confirmation_required only for private appointment access', async () => {
    const { app } = setup();
    const { body: spec } = await request(app).get('/openapi.json');
    for (const name of ['check_availability', 'access_appointments', 'create_appointment',
      'reschedule_appointment', 'cancel_appointment', 'create_lead']) {
      const response = spec.paths['/api/retell/' + name.replaceAll('_', '-')].post.responses['200'];
      const schemaName = response.content['application/json'].schema.$ref.split('/').at(-1);
      expect(JSON.stringify(spec.components.schemas[schemaName]).includes('confirmation_required'), name)
        .toBe(name === 'access_appointments');
    }
  });

});
