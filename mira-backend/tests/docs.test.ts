import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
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
      '/health', '/ready', '/api/retell/get-business-information', '/api/retell/get-services',
      '/api/retell/get-service-details', '/api/retell/search-business-knowledge', '/api/retell/verify-service-area', '/api/retell/log-knowledge-gap',
      '/api/retell/get-pricing-requirements', '/api/retell/calculate-estimate',
      '/api/retell/check-availability', '/api/retell/create-appointment', '/api/retell/create-lead', '/api/webhooks/retell',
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
      else if (path === '/health' || path === '/ready' || path === '/api/oauth/google/callback') expect(operation.get?.security).toEqual([]);
    }
    const serialized = JSON.stringify(spec);
    for (const secret of [env.API_KEY, env.RETELL_API_KEY!, env.DATABASE_URL]) expect(serialized).not.toContain(secret);
  });

  it('retains runtime validation constraints and input defaults in request schemas', async () => {
    const { app } = setup();
    const { body: { components: { schemas } } } = await request(app).get('/openapi.json');
    expect(schemas.BookingInput.additionalProperties).toBe(false);
    expect(schemas.BookingInput.required).not.toContain('booking_request_id');
    expect(schemas.BookingInput.properties).not.toHaveProperty('business_id');
    expect(schemas.BookingInput.required).not.toContain('sms_consent');
    expect(schemas.BookingInput.properties.sms_consent.default).toBe(false);
    expect(schemas.BookingInput.properties.customer_phone).toMatchObject({ type: 'string', minLength: 1, maxLength: 40 });
    expect(schemas.BookingInput.properties.customer_name.maxLength).toBe(120);
    expect(schemas.BookingInput.properties.appointment_start.format).toBe('date-time');
    expect(schemas.AvailabilityInput.properties.period).toMatchObject({ enum: ['morning', 'afternoon', 'evening', 'any'], default: 'any' });
    expect(schemas.LeadInput.required).not.toContain('caller_number');
    expect(schemas.CalculateEstimateInput.additionalProperties).toBe(false);
    expect(schemas.CalculateEstimateInput.properties.inputs.items.properties.fields.items.additionalProperties).toBe(false);
    expect(schemas.LeadInput.properties.urgency.default).toBe('unknown');
  });

  it('executes signed requests from the documented envelopes', async () => {
    const { app, env, calendar, store } = setup();
    const { body: spec } = await request(app).get('/openapi.json');
    const example = (path: string) => spec.paths['/api/retell/' + path].post.requestBody.content['application/json'].example;
    const send = (path: string, overrides: object = {}) => {
      const { name, args } = example(path);
      return signedTool(app, name, { ...args, ...overrides });
    };
    for (const path of ['get-business-information', 'get-services', 'get-service-details', 'search-business-knowledge',
      'verify-service-area', 'log-knowledge-gap', 'get-pricing-requirements', 'calculate-estimate', 'check-availability', 'create-appointment', 'create-lead']) {
      await request(app).post('/api/retell/' + path).set('x-api-key', env.API_KEY).send(example(path)).expect(401);
    }
    expect(store.leads.size).toBe(0);
    expect(calendar.inserts).toBe(0);
    await send('get-business-information').expect(200);
    const matched = await send('get-services', { service_query: 'pipe repair' }).expect(200);
    const service_id = matched.body.matches[0].service_id;
    await send('get-service-details', { service_ids: [service_id] }).expect(200);
    await send('search-business-knowledge').expect(200);
    await send('verify-service-area', { service_ids: [service_id] }).expect(200);
    await send('log-knowledge-gap').expect(200);
    const available = await send('check-availability', { service_id }).expect(200);
    expect(available.body.available_slots.length).toBeGreaterThan(0);
    const booking = { service_id, appointment_start: available.body.available_slots[0].start };
    const booked = await send('create-appointment', booking).expect(200);
    const retry = await send('create-appointment', booking).expect(200);
    expect(retry.body.appointment_id).toBe(booked.body.appointment_id);
    expect(calendar.inserts).toBe(1);
    await send('create-lead').expect(200);
    expect(store.leads.size).toBe(1);
    await request(app).post('/api/webhooks/retell').set('x-api-key', env.API_KEY).send({ event: 'call_ended' }).expect(401);
  });

  it('documents empty startup arguments and does not expose tenant identifiers', async () => {
    const { app } = setup();
    const { body: spec } = await request(app).get('/openapi.json');
    const startup = spec.paths['/api/retell/get-business-information'].post.requestBody.content['application/json'].example;
    expect(startup.args).toEqual({});
    expect(JSON.stringify(spec)).not.toContain('demo-business');
  });

  it('keeps generated Retell definitions aligned with the signed API contract', async () => {
    const { app } = setup();
    const { body: spec } = await request(app).get('/openapi.json');
    for (const name of Object.keys(retellArguments)) {
      const operation = spec.paths['/api/retell/' + name.replaceAll('_', '-')].post;
      const input = operation.requestBody.content['application/json'].schema.properties.args.$ref.split('/').at(-1);
      const { properties, required, additionalProperties } = spec.components.schemas[input];
      const definition = JSON.parse(await readFile(new URL('../docs/retell-functions/' + name + '.json', import.meta.url), 'utf8'));
      expect(definition.required, name).toEqual(required);
      expect(definition.additionalProperties, name).toEqual(additionalProperties);
      const parameters = Object.fromEntries(Object.entries(definition.properties).map(([key, property]) => {
        const { description: _description, ...schema } = property as Record<string, unknown>;
        return [key, schema];
      }));
      const expected = name === 'create_appointment'
        ? Object.fromEntries(Object.entries(properties).map(([key, property]) => [key, { type: (property as { type: string }).type }]))
        : properties;
      expect(parameters, name).toEqual(expected);
    }
  });

});
