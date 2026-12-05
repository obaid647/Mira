import { describe, it, expect } from 'vitest';
import { businessInformation, requireBusiness } from '../src/modules/businesses/business.service.js';
import { verifyService, requireService } from '../src/modules/services/service.service.js';
import { MemoryStore, now } from './helpers.js';
describe('Business and service verification', () => {
  it('returns sample business information and local clock', async () => { const store = new MemoryStore(); const result = await businessInformation(store, store.businesses.get('demo-business')!, now); expect(result.is_sample_data).toBe(true); expect(result.timezone).toBe('America/Toronto'); expect(result.current_local_time).toContain('2026-10-11'); expect(result.capabilities).toMatchObject({ direct_booking: true, estimates: false }); });
  it('reports missing business', async () => { await expect(requireBusiness(new MemoryStore(), 'missing')).rejects.toMatchObject({ code: 'BUSINESS_NOT_FOUND' }); });
  it('matches configured aliases without inventing price', async () => {
    const result = await verifyService(new MemoryStore(), 'demo-business', 'Hi, my leaking basement pipe needs repair');
    expect(result).toMatchObject({ status: 'supported', matches: [{ service_id: 'pipe-repair', duration_minutes: 60 }] });
    expect(result.matches[0]).not.toHaveProperty('price');
  });
  it('uses configured descriptions', async () => {
    expect(await verifyService(new MemoryStore(), 'demo-business', 'Repair of leaking domestic water pipes')).toMatchObject({ status: 'supported' });
  });
  it('returns unsupported when the catalogue has no evidence', async () => {
    expect(await verifyService(new MemoryStore(), 'demo-business', 'install a solar panel')).toMatchObject({ status: 'unsupported', matches: [] });
  });
  it('requires clarification for alternatives', async () => {
    expect(await verifyService(new MemoryStore(), 'demo-business', 'leaking pipe or blocked drain')).toMatchObject({ status: 'ambiguous', matches: [] });
  });
  it('does not offer inactive or cross-business services', async () => {
    const store = new MemoryStore();
    store.serviceRecords[0]!.active = false;
    expect(await verifyService(store, 'demo-business', 'pipe repair')).toMatchObject({ status: 'unsupported', matches: [] });
    await expect(requireService(store, 'another', 'pipe-repair')).rejects.toMatchObject({ code: 'SERVICE_NOT_FOUND' });
  });
});
