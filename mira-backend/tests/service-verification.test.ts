import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { demoBusiness, demoServices } from '../prisma/demo-data.js';
import { FakeCalendar, MemoryLock, MemoryStore, now, signedTool, testEnv } from './helpers.js';

function setup() {
  const store = new MemoryStore();
  const app = createApp({ env: testEnv(), store, calendar: new FakeCalendar(), lock: new MemoryLock(), logger: createLogger('silent'), now });
  const verify = async (service_query: string, agent_id = 'agent-demo') => {
    await signedTool(app, 'get_business_information').expect(200);
    return signedTool(app, 'resolve_service_request', { purpose: 'information', service_query }, { call: { agent_id } });
  };
  return { store, verify };
}

describe('Service verification response', () => {
  it('returns current configured details for a natural variation', async () => {
    const { store, verify } = setup();
    Object.assign(store.serviceRecords[0]!, { name: 'Domestic Pipe Repair', durationMinutes: 75, emergencyEligible: false });
    const response = await verify('my kitchen pipes are leaking');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ success: true, status: 'supported',
      matches: [{ service_id: 'pipe-repair', name: 'Domestic Pipe Repair', duration_minutes: 75, emergency_eligible: false }],
      candidates: [], unresolved: [], is_sample_data: true });
  });

  it('returns alternatives as candidates rather than verified matches', async () => {
    const { verify } = setup();
    const response = await verify('leaking pipe or blocked drain');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'ambiguous', matches: [],
      candidates: [{ service_id: 'pipe-repair', offered: true }, { service_id: 'drain-cleaning', offered: true }] });
  });

  it.each(['leaking pipe and blocked drain', 'leaking pipe, and blocked drain'])('verifies distinct requests for %s', async query => {
    const { verify } = setup();
    const { body } = await verify(query);
    expect(body).toMatchObject({ status: 'supported', matches: [{ service_id: 'pipe-repair' }, { service_id: 'drain-cleaning' }], unresolved: [] });
  });

  it('preserves a catalogue name containing a conjunction', async () => {
    const { store, verify } = setup();
    store.serviceRecords[0]!.aliases.push('pipe and fittings');
    const { body } = await verify('pipe and fittings plus blocked drain');
    expect(body).toMatchObject({ status: 'supported', matches: [{ service_id: 'pipe-repair' }, { service_id: 'drain-cleaning' }], unresolved: [] });
  });

  it.each(['my sink is leaking', 'install solar panels', 'repair', 'please help me', 'not pipe repair'])
  ('returns no verified match for %s', async query => {
    const { verify } = setup();
    const response = await verify(query);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ success: true, status: 'unsupported', matches: [], candidates: [] });
  });

  it('preserves unsupported and does not use activity to resolve ambiguity', async () => {
    const { store, verify } = setup();
    store.serviceRecords[0]!.active = false;
    const unsupported = await verify('kitchen pipes are leaking');
    expect(unsupported.status).toBe(200);
    expect(unsupported.body).toMatchObject({ status: 'unsupported', matches: [], candidates: [] });
    const partial = await verify('leaking pipe and blocked drain');
    expect(partial.body).toMatchObject({ status: 'partial', matches: [{ service_id: 'drain-cleaning' }], unresolved: [{ reason: 'not_offered' }] });
    const ambiguous = await verify('blocked drain or leaking pipe');
    expect(ambiguous.body).toMatchObject({ status: 'ambiguous', matches: [],
      candidates: [{ service_id: 'drain-cleaning', offered: true }, { service_id: 'pipe-repair', offered: false }] });
  });

  it('keeps duplicate exact aliases ambiguous and returns each configured candidate once', async () => {
    const { store, verify } = setup();
    store.serviceRecords[2]!.aliases.push('pipe leak', 'pipe leak');
    const response = await verify('pipe leak');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'ambiguous', matches: [],
      candidates: [{ service_id: 'fixture-repair' }, { service_id: 'pipe-repair' }] });
  });

  it('reflects catalog changes on the next request without restarting', async () => {
    const { store, verify } = setup();
    expect((await verify('garden hose leaks')).body.status).toBe('unsupported');
    store.serviceRecords[0]!.aliases.push('leaking garden hose');
    expect((await verify('garden hose leaks')).body.matches[0].service_id).toBe('pipe-repair');
    store.serviceRecords[0]!.active = false;
    expect((await verify('garden hose leaks')).body.status).toBe('unsupported');
    store.serviceRecords = store.serviceRecords.filter(service => service.id !== 'pipe-repair');
    expect((await verify('garden hose leaks')).body.status).toBe('unsupported');
  });

  it('does not match or expose another business catalog', async () => {
    const { store, verify } = setup();
    store.businesses.set('another', demoBusiness('another', undefined, 'another'));
    const foreign = demoServices('another');
    foreign[0]!.aliases.push('garden hose leak');
    store.serviceRecords.push(...foreign);
    expect((await verify('garden hose leak')).body).toMatchObject({ status: 'unsupported', candidates: [] });
    expect((await verify('leaking pipe and blocked drain')).body.matches).toMatchObject([{ service_id: 'pipe-repair' }, { service_id: 'drain-cleaning' }]);
    expect((await verify('garden hose leak', 'another')).status).toBe(401);
  });
});
