import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { secretHash } from '../src/middleware/auth.js';
import { demoBusiness, demoServices } from '../prisma/demo-data.js';
import { MemoryStore, MemoryLock, FakeCalendar, testEnv, now, callBooking, publication, signedTool } from './helpers.js';
import { businessConfigSchema } from '../src/modules/businesses/business.schema.js';

function setup() {
  const store = new MemoryStore(), calendar = new FakeCalendar();
  store.businesses.get('demo-business')!.receptionistInstructions = 'Ask about parking.';
  store.businesses.set('other', { ...demoBusiness('other', 'other-calendar', 'agent-other'), name: 'Other business', publication: publication('other'), receptionistInstructions: 'Ask about pets.', operatingHours: { '1': [{ open: '10:00', close: '16:00' }] } });
  store.serviceRecords.push(...demoServices('other'));
  store.credentials.set(secretHash('other-key'), { id: 'other-key-id', businessId: 'other', kind: 'tools', revokedAt: null });
  store.credentials.set(secretHash('management'), { id: 'management-id', businessId: 'other', kind: 'management', revokedAt: null });
  store.numbers.set('+15195550100', 'demo-business'); store.numbers.set('+15195550200', 'other');
  const app = createApp({ env: testEnv(), store, calendar, lock: new MemoryLock(), logger: createLogger('silent'), now });
  const signed = (name: string, args: object = {}, agent = 'agent-other', key = 'other-key', callId = 'call-other', extra: object = {}) =>
    signedTool(app, name, args, { key, call: { agent_id: agent, call_id: callId, ...extra } });
  return { app, store, calendar, signed };
}
describe('Independent businesses', () => {
  it('authorizes only matching tenant credentials and enforces credential purpose and revocation', async () => {
    const { signed, store } = setup();
    const demo = () => signed('get_business_information', {}, 'agent-demo', testEnv().API_KEY, 'call-demo');
    expect((await signed('get_business_information')).body).toMatchObject({ name: 'Other business' });
    expect((await demo()).body).not.toHaveProperty('receptionist_instructions');
    for (const [key, agent] of [['other-key', 'agent-demo'], [testEnv().API_KEY, 'agent-other'], ['management', 'agent-other'], [testEnv().OPERATOR_API_KEY, 'agent-other']]) {
      expect((await signed('get_business_information', {}, agent, key)).status).toBe(401);
    }
    store.credentials.get(secretHash('other-key'))!.revokedAt = new Date();
    expect((await signed('get_business_information')).status).toBe(401);
    expect((await demo()).status).toBe(200);
  });

  it('requires successful current-version startup and verifies inbound called numbers', async () => {
    const { signed, store } = setup();
    expect((await signed('get_services', { service_query: 'pipe' })).body.error_code).toBe('BUSINESS_CONTEXT_REQUIRED');
    expect((await signed('get_business_information', {}, 'agent-other', testEnv().API_KEY)).status).toBe(401);
    const mismatch = { call_type: 'phone_call', direction: 'inbound', to_number: '+15195550100' };
    expect((await signed('get_business_information', {}, undefined, undefined, undefined, mismatch)).status).toBe(401);
    const valid = { ...mismatch, to_number: '+15195550200' };
    const call = (name: string, args: object = {}) => signed(name, args, undefined, undefined, undefined, valid);
    expect((await call('get_business_information')).status).toBe(200);
    expect((await call('get_services', { service_query: 'pipe repair' })).body.matches).toMatchObject([{ service_id: 'other:pipe-repair' }]);
    expect((await call('get_services', { business_id: 'demo-business', service_query: 'pipe repair' })).status).toBe(400);
    store.businesses.get('other')!.publication!.versionId = 'other-new';
    expect((await call('get_services', { service_query: 'pipe repair' })).body.error_code).toBe('BUSINESS_CONTEXT_REQUIRED');
    expect((await call('get_business_information')).body.configuration_version_id).toBe('other-new');
    expect((await call('get_services', { service_query: 'pipe repair' })).status).toBe(200);
    expect((await signed('get_business_information', {}, 'agent-demo', testEnv().API_KEY)).status).toBe(401);
  });

  it('keeps bookings, customer identities and call retries independent', async () => {
    const { signed, store } = setup();
    const demo = (name: string, args: object = {}) => signed(name, args, 'agent-demo', testEnv().API_KEY, 'call-demo');
    await demo('get_business_information').expect(200);
    await signed('get_business_information').expect(200);
    const a = callBooking(), b = callBooking({ service_id: 'other:pipe-repair', appointment_start: '2026-10-12T10:00:00-04:00' });
    const [first, second] = await Promise.all([demo('create_appointment', a), signed('create_appointment', b)]);
    expect(first.status).toBe(200); expect(second.status).toBe(200); expect(first.body.appointment_id).not.toBe(second.body.appointment_id);
    expect(store.customers.size).toBe(2); expect(store.attempts.size).toBe(2);
    expect((await demo('create_appointment', a)).body.appointment_id).toBe(first.body.appointment_id);
    expect((await signed('create_appointment', b)).body.appointment_id).toBe(second.body.appointment_id);
    await signed('get_business_information', {}, undefined, undefined, 'foreign-service').expect(200);
    expect((await signed('create_appointment', { ...b, service_id: 'pipe-repair' }, undefined, undefined, 'foreign-service')).status).toBe(404);
    expect(await store.appointment(first.body.booking_request_id, 'missing')).toBeNull();
  });
  it('does not suppress a foreign call owner check when a webhook receipt already exists', async () => {
    const { store } = setup();
    const update = { businessId: 'demo-business', callId: 'one-call', event: 'call_ended' as const, status: 'ended', rank: 2 };
    await store.recordWebhook(update);
    await expect(store.recordWebhook({ ...update, businessId: 'other' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
  it('returns an existing lead on retry after lead capture is disabled', async () => {
    const { signed, store } = setup();
    const input = { service_requested: 'pipe repair', notes: 'Please call', lead_request_id: 'lead-1' };
    await signed('get_business_information').expect(200);
    const lead = await signed('create_lead', input).expect(200);
    const business = store.businesses.get('other')!;
    business.publication = { ...business.publication!, versionId: 'other-next', leadCapture: false };
    await signed('get_business_information').expect(200);
    expect((await signed('create_lead', input).expect(200)).body.lead_id).toBe(lead.body.lead_id);
    expect((await signed('create_lead', { ...input, lead_request_id: 'lead-2' }).expect(409)).body.error_code).toBe('CAPABILITY_UNAVAILABLE');
    expect(store.leads.size).toBe(1);
  });
  it('rejects overlapping business hours', () => {
    expect(businessConfigSchema.safeParse({ ...demoBusiness(), operatingHours: { '1': [{ open: '09:00', close: '12:00' }, { open: '11:00', close: '13:00' }] } }).success).toBe(false);
  });
  it('keeps a failed startup lookup from enabling subsequent tools', async () => {
    const { signed, store } = setup();
    vi.spyOn(store, 'callContext').mockRejectedValueOnce(new Error('private'));
    expect((await signed('get_business_information', {})).status).toBe(500);
    expect((await signed('get_services', { service_query: 'pipe' })).body.error_code).toBe('BUSINESS_CONTEXT_REQUIRED');
  });
});
