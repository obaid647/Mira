import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { FakeCalendar, MemoryLock, MemoryStore, booking, callBooking, now, signedTool, testEnv } from './helpers.js';
function signature(body: string, time = Date.now()) { return `v=${time},d=${createHmac('sha256', testEnv().RETELL_API_KEY!).update(body + time).digest('hex')}`; }
async function start(app: ReturnType<typeof createApp>, callId: string) {
  const raw = JSON.stringify({ name: 'get_business_information', args: {}, call: { call_id: callId, agent_id: 'agent-demo' } });
  await request(app).post('/api/retell/get-business-information').set('x-api-key', testEnv().API_KEY).set('x-retell-signature', signature(raw)).set('Content-Type', 'application/json').send(raw).expect(200);
}
const setup = () => { const store = new MemoryStore(), calendar = new FakeCalendar(); return { store, calendar, app: createApp({ env: testEnv(), store, calendar, lock: new MemoryLock(), logger: createLogger('silent'), now }) }; };
describe('Retell functions and webhooks', () => {
  it('rejects a raw booking even in an authenticated call',async()=>{
    const {app,store,calendar}=setup(); await start(app,'call-trusted');
    await signedTool(app,'commit_action',callBooking(),{call:{call_id:'call-trusted'}}).expect(400);
    expect(store.attempts.size).toBe(0); expect(calendar.inserts).toBe(0);
  });
  it('verifies exact raw JSON bytes including whitespace and unicode', async () => { const { app } = setup(); await start(app, 'café'); const raw = '{ "name": "resolve_service_request", "args": {"purpose":"information","service_query":"leaking pipe"}, "call":{"call_id":"café","agent_id":"agent-demo"} }'; const r = await request(app).post('/api/retell/resolve-service-request').set('x-api-key', testEnv().API_KEY).set('x-retell-signature', signature(raw)).set('Content-Type', 'application/json').send(raw); expect(r.status).toBe(200); });
  it('rejects unsigned envelopes, tampered bodies and expired signatures', async () => { const { app } = setup(); const raw = JSON.stringify({ name: 'get_business_information', args: {}, call: { call_id: 'c', agent_id: 'agent-demo' } }); for (const sig of ['', signature(raw + ' '), signature(raw, Date.now() - 600000)]) { const r = await request(app).post('/api/retell/get-business-information').set('x-api-key', testEnv().API_KEY).set('x-retell-signature', sig).set('Content-Type', 'application/json').send(raw); expect(r.status).toBe(401); } });
  it('rejects wrong function names, untrusted call arguments and business spoofing', async () => { const { app } = setup(); const raw = JSON.stringify({ name: 'wrong', args: {}, call: { call_id: 'c', agent_id: 'agent-demo' } }); expect((await request(app).post('/api/retell/get-business-information').set('x-api-key', testEnv().API_KEY).set('x-retell-signature', signature(raw)).set('Content-Type', 'application/json').send(raw)).status).toBe(400); await signedTool(app, 'get_business_information').expect(200); expect((await signedTool(app, 'commit_action', { ...callBooking(), retell_call_id: 'spoof' })).status).toBe(400); expect((await signedTool(app, 'get_business_information', { business_id: 'demo-business' })).status).toBe(400); expect((await request(app).post('/api/retell/get-business-information').set('x-api-key', testEnv().API_KEY).send({ business_id: 'another' })).status).toBe(401); });
  it('rejects direct lead input on the signed Retell contract', async () => {
    const { app } = setup();
    await signedTool(app, 'get_business_information').expect(200);
    await signedTool(app, 'commit_action', { notes: 'Please call', lead_request_id: 'direct' }).expect(400);
  });
  it('deduplicates and handles out-of-order lifecycle events without transcripts or recordings', async () => { const { app, store } = setup(); const send = async (event: string) => { const raw = JSON.stringify({ event, call: { call_id: 'call-webhook', agent_id: 'agent-demo', call_status: event === 'call_started' ? 'ongoing' : 'ended', start_timestamp: 1791716400000, end_timestamp: 1791716700000, transcript: 'private transcript', recording_url: 'https://example.com/private', call_analysis: { call_summary: 'Sample summary' } } }); return request(app).post('/api/webhooks/retell').set('x-retell-signature', signature(raw)).set('Content-Type', 'application/json').send(raw); }; for (const event of ['call_analyzed', 'call_analyzed', 'call_ended', 'call_started']) expect((await send(event)).status).toBe(204); expect(store.calls.size).toBe(1); expect(store.receipts.size).toBe(3); expect(store.calls.get('call-webhook')).toMatchObject({ status: 'ended', rank: 3, summary: 'Sample summary' }); expect(store.calls.get('call-webhook')!.transcript).toBeUndefined(); expect(store.calls.get('call-webhook')!.recordingUrl).toBeUndefined(); });
  it('requires webhook authenticity and returns failure when durable storage fails', async () => { const { app, store } = setup(); const raw = JSON.stringify({ event: 'call_ended', call: { call_id: 'c', agent_id: 'agent-demo' } }); expect((await request(app).post('/api/webhooks/retell').send(JSON.parse(raw))).status).toBe(401); vi.spyOn(store, 'recordWebhook').mockRejectedValue(new Error('private database error')); expect((await request(app).post('/api/webhooks/retell').set('x-retell-signature', signature(raw)).set('Content-Type', 'application/json').send(raw)).status).toBe(500); });
});
