import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { secretHash } from '../src/middleware/auth.js';
import { demoBusiness, demoServices } from '../prisma/demo-data.js';
import { MemoryStore, MemoryLock, FakeCalendar, testEnv, now, booking } from './helpers.js';
import { businessConfigSchema } from '../src/modules/businesses/business.schema.js';

function setup() {
  const store = new MemoryStore(), calendar = new FakeCalendar();
  store.businesses.get('demo-business')!.receptionistInstructions = 'Ask about parking.';
  store.businesses.set('other', { ...demoBusiness('other', 'other-calendar', 'agent-other'), name: 'Other business', receptionistInstructions: 'Ask about pets.', operatingHours: { '1': [{ open: '10:00', close: '16:00' }] } });
  store.serviceRecords.push(...demoServices('other').map(s => ({ ...s, price: '99.50' })));
  store.credentials.set(secretHash('other-key'), { id: 'other-key-id', businessId: 'other', kind: 'tools', revokedAt: null });
  store.credentials.set(secretHash('management'), { id: 'management-id', businessId: 'other', kind: 'management', revokedAt: null });
  store.numbers.set('+15195550100', 'demo-business'); store.numbers.set('+15195550200', 'other');
  const app = createApp({ env: testEnv(), store, calendar, lock: new MemoryLock(), logger: createLogger('silent'), now });
  const signed = (name: string, args: object, agent = 'agent-other', key = 'other-key', callId = 'call-other', extra: object = {}) => {
    const raw = JSON.stringify({ name, args, call: { agent_id: agent, call_id: callId, call_type: 'web_call', ...extra } }), time = Date.now();
    return request(app).post('/api/retell/' + name.replaceAll('_', '-')).set('x-api-key', key).set('x-retell-signature', `v=${time},d=${createHmac('sha256', testEnv().RETELL_API_KEY!).update(raw + time).digest('hex')}`).set('Content-Type', 'application/json').send(raw);
  };
  return { app, store, calendar, signed };
}
describe('Independent businesses', () => {
  it('authorizes only matching tenant credentials and enforces credential purpose and revocation', async () => {
    const { app, store } = setup();
    const send = (key: string, business_id: string) => request(app).post('/api/retell/get-business-information').set('x-api-key', key).send({ business_id });
    expect((await send('other-key', 'other')).body.receptionist_instructions).toBe('Ask about pets.');
    expect((await send(testEnv().API_KEY, 'demo-business')).body.receptionist_instructions).toBe('Ask about parking.');
    for (const [key, business] of [['other-key', 'demo-business'], [testEnv().API_KEY, 'other'], ['management', 'other'], [testEnv().OPERATOR_API_KEY, 'other']]) expect((await send(key!, business!)).status).toBe(401);
    store.credentials.get(secretHash('other-key'))!.revokedAt = new Date();
    expect((await send('other-key', 'other')).status).toBe(401); expect((await send(testEnv().API_KEY, 'demo-business')).status).toBe(200);
  });
  it('requires successful startup retrieval, binds signed agents and verifies inbound called numbers', async () => {
    const { signed } = setup();
    expect((await signed('get_services', { business_id: 'other', service_query: 'pipe' })).body.error_code).toBe('BUSINESS_CONTEXT_REQUIRED');
    expect((await signed('get_business_information', { business_id: 'other' }, 'agent-other', testEnv().API_KEY)).status).toBe(401);
    const mismatch = { call_type: 'phone_call', direction: 'inbound', to_number: '+15195550100' };
    expect((await signed('get_business_information', { business_id: 'other' }, undefined, undefined, undefined, mismatch)).status).toBe(401);
    const valid = { ...mismatch, to_number: '+15195550200' };
    expect((await signed('get_business_information', { business_id: 'other' }, undefined, undefined, undefined, valid)).status).toBe(200);
    expect((await signed('get_services', { business_id: 'other', service_query: 'pipe repair' }, undefined, undefined, undefined, valid)).body.service.price).toBe('99.50');
    expect((await signed('get_business_information', { business_id: 'demo-business' }, 'agent-demo', testEnv().API_KEY)).status).toBe(401);
  });
  it('keeps bookings, customer identities and identical request IDs independent', async () => {
    const { app, store } = setup();
    const a = booking(), b = booking({ business_id: 'other', service_id: 'other:pipe-repair', appointment_start: '2026-10-12T10:00:00-04:00' });
    const send = (input: typeof a, key: string) => request(app).post('/api/retell/create-appointment').set('x-api-key', key).send(input);
    const [first, second] = await Promise.all([send(a, testEnv().API_KEY), send(b, 'other-key')]);
    expect(first.status).toBe(200); expect(second.status).toBe(200); expect(first.body.appointment_id).not.toBe(second.body.appointment_id);
    expect(store.customers.size).toBe(2); expect(store.attempts.size).toBe(2);
    expect((await send(a, testEnv().API_KEY)).body.appointment_id).toBe(first.body.appointment_id);
    expect((await send(b, 'other-key')).body.appointment_id).toBe(second.body.appointment_id);
    expect((await send({ ...b, service_id: 'pipe-repair', booking_request_id: 'another' }, 'other-key')).status).toBe(404);
    expect((await store.appointment(a.booking_request_id, 'missing'))).toBeNull();
  });
  it('does not suppress a foreign call owner check when a webhook receipt already exists', async () => {
    const { store } = setup();
    const update = { businessId: 'demo-business', callId: 'one-call', event: 'call_ended' as const, status: 'ended', rank: 2 };
    await store.recordWebhook(update);
    await expect(store.recordWebhook({ ...update, businessId: 'other' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
  it('rejects overlapping business hours', () => {
    expect(businessConfigSchema.safeParse({ ...demoBusiness(), operatingHours: { '1': [{ open: '09:00', close: '12:00' }, { open: '11:00', close: '13:00' }] } }).success).toBe(false);
  });
  it('keeps a failed startup lookup from enabling subsequent tools', async () => {
    const { signed, store } = setup();
    vi.spyOn(store, 'business').mockRejectedValueOnce(new Error('private'));
    expect((await signed('get_business_information', { business_id: 'other' })).status).toBe(500);
    expect((await signed('get_services', { business_id: 'other', service_query: 'pipe' })).body.error_code).toBe('BUSINESS_CONTEXT_REQUIRED');
  });
});
