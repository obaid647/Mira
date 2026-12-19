import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { evaluateCoverage, normalizeLocation } from '../src/modules/service-area/coverage.js';
import { verifyAreaToken } from '../src/modules/service-area/service-area.service.js';
import { sanitizeQuestionSummary } from '../src/modules/knowledge/knowledge.service.js';
import type { KnowledgeEntry, ServiceAreaRule } from '../src/types/domain.js';
import { createLogger } from '../src/utils/logger.js';
import { FakeCalendar, MemoryLock, MemoryStore, now, signedTool, testEnv } from './helpers.js';

const businessId = 'demo-business';
const versionId = 'demo-business-v1';
const secret = 'unit-test-area-token-secret-not-for-use';
const location = { country: 'CA', region: 'ON', city: 'Example City', postal_code: 'A1A 2B2' };
const serviceId = 'pipe-repair';
const rule: ServiceAreaRule = { area_id: 'city', country: 'CA', city: 'Example City', sourceRow: 2, supported: true, service_ids: [] };

function setup() {
  const store = new MemoryStore();
  const business = store.businesses.get(businessId)!;
  const appointment = { appointment_type_id: 'visit', name: 'Repair visit', location: 'on_site' as const,
    purpose: 'direct' as const, duration_minutes: 60, sourceRow: 2, calendar_ref: 'private-calendar-id' };
  Object.assign(business.publication!, { serviceAreaCheck: true, areas: [rule], appointmentTypes: [appointment], knowledgeVersion: 'faq-v1' });
  store.serviceRecords[0]!.profile = { externalId: 'repair', sourceRow: 2 };
  const app = createApp({ env: { ...testEnv(), AREA_TOKEN_SECRET: secret }, store, calendar: new FakeCalendar(),
    lock: new MemoryLock(), logger: createLogger('silent'), now });
  const addEntry = (entry: Partial<KnowledgeEntry> & Pick<KnowledgeEntry, 'questionId' | 'answer'>) => store.knowledgeRecords.push({
    businessId, versionId, question: 'Which methods of payment do you accept?', questionAliases: ['How can I pay?'],
    serviceId: null, section: 'Payment', paragraph: 3, ...entry,
  });
  return { app, business, store, addEntry };
}

describe('Verified business knowledge', () => {
  it('selects approved variants and scope and surfaces conflicting answers', async () => {
    const { app, addEntry } = setup();
    addEntry({ questionId: 'FAQ01', answer: 'Credit cards and cash are accepted.' });
    addEntry({ questionId: 'FAQ02', answer: 'Credit cards are accepted for this service.', serviceId });
    addEntry({ questionId: 'FAQ03', answer: 'Call to confirm details.', question: 'How do I get ready?', questionAliases: [] });
    await signedTool(app, 'get_business_information').expect(200);
    const query = (question: string, service_ids?: string[]) => signedTool(app, 'search_business_knowledge', { question, service_ids }).expect(200);
    expect((await query('how can I pay')).body).toMatchObject({ status: 'verified', results: [{ answer: 'Credit cards and cash are accepted.' }] });
    expect((await query('HOW CAN I PAY?', [serviceId])).body).toMatchObject({ status: 'verified', results: [{
      service_id: serviceId, answer: 'Credit cards are accepted for this service.', sources: [{ question_id: 'FAQ02' }],
    }] });
    expect((await query('Are credit cards accepted for the repair?')).body.status).toBe('missing');
    addEntry({ questionId: 'FAQ04', answer: 'Cash only.', serviceId });
    expect((await query('How can I pay?', [serviceId])).body).toMatchObject({ status: 'conflict', results: [{ status: 'conflict', answer: null,
      sources: [{ question_id: 'FAQ02' }, { question_id: 'FAQ04' }] }] });
  });

  it('records an unresolved scope alongside a verified answer from the same request', async () => {
    const { app, addEntry, store } = setup();
    addEntry({ questionId: 'FAQ01', answer: 'Credit cards accepted.', serviceId });
    await signedTool(app, 'get_business_information').expect(200);
    const args = { question: 'How can I pay?', service_ids: [serviceId, 'drain-cleaning'] };
    const result = await signedTool(app, 'search_business_knowledge', args).expect(200);
    expect(result.body.results).toMatchObject([{ service_id: serviceId, status: 'verified' },
      { service_id: 'drain-cleaning', status: 'missing', answer: null }]);
    expect([...store.gaps.values()]).toMatchObject([{ serviceId: 'drain-cleaning', reason: 'MISSING' }]);
  });

  it('keeps closed and unknown days distinct and excludes calendar settings from facts', async () => {
    const { app, business } = setup();
    business.operatingHours = { '1': [{ open: '09:00', close: '17:00' }], '2': [] };
    await signedTool(app, 'get_business_information', { fact: 'hours' }).expect(409);
    const startup = await signedTool(app, 'get_business_information').expect(200);
    expect(startup.body.capabilities).toMatchObject({ knowledge_search: false, service_area_check: true });
    const hours = await signedTool(app, 'get_business_information', { fact: 'hours' }).expect(200);
    expect(hours.body.value).toEqual(business.operatingHours);
    expect(hours.body.value).not.toHaveProperty('3');
    const types = await signedTool(app, 'get_business_information', { fact: 'appointment_types' }).expect(200);
    expect(types.body.value).toEqual([{ appointment_type_id: 'visit', name: 'Repair visit', location: 'on_site', purpose: 'direct', duration_minutes: 60 }]);
  });

  it('rejects results that become stale during the read', async () => {
    const { app, business, store, addEntry } = setup();
    addEntry({ questionId: 'FAQ01', answer: 'Credit cards accepted.' });
    await signedTool(app, 'get_business_information').expect(200);
    const read = store.knowledgeEntries.bind(store);
    vi.spyOn(store, 'knowledgeEntries').mockImplementationOnce(async (...args) => {
      store.businesses.set(businessId, { ...business, publication: { ...business.publication!, revision: 2 } });
      return read(...args);
    });
    const response = await signedTool(app, 'search_business_knowledge', { question: 'How can I pay?' }).expect(409);
    expect(response.body.error_code).toBe('BUSINESS_CONTEXT_REQUIRED');
    expect(response.body).not.toHaveProperty('results');
  });

  it('deduplicates caller-safe gaps and discards personalized summaries', async () => {
    const { app, store } = setup();
    await signedTool(app, 'get_business_information').expect(200);
    const safe = { question: 'Do you offer a warranty?' };
    await signedTool(app, 'search_business_knowledge', safe).expect(200);
    await signedTool(app, 'search_business_knowledge', safe).expect(200);
    await signedTool(app, 'search_business_knowledge', { ...safe, question: 'When is my appointment at 42 Sample Street?' }).expect(200);
    expect([...store.gaps.values()].map(gap => gap.questionSummary)).toEqual(['Do you offer a warranty?', null]);
    expect(sanitizeQuestionSummary('When is jane smith’s appointment?')).toBeNull();
    expect(sanitizeQuestionSummary('Do you offer a warranty? example@example.test')).toBe('Do you offer a warranty?');
  });
});

describe('Service area verification', () => {
  it.each([
    ['Alberta', 'AB'], ['British Columbia', 'BC'], ['Manitoba', 'MB'], ['New Brunswick', 'NB'],
    ['Newfoundland and Labrador', 'NL'], ['Northwest Territories', 'NT'], ['Nova Scotia', 'NS'],
    ['Nunavut', 'NU'], ['Ontario', 'ON'], ['Prince Edward Island', 'PE'], ['Québec', 'QC'],
    ['Saskatchewan', 'SK'], ['Yukon', 'YT'],
  ])('normalizes %s to the standard code %s only for Canadian locations', (region, code) => {
    expect(normalizeLocation({ country: ' ca ', region: ` ${region.toUpperCase().replaceAll(' ', '  ')} ` }))
      .toEqual(normalizeLocation({ country: 'CA', region: code }));
    expect(normalizeLocation({ country: 'US', region }).region).toBe(region.toLowerCase());
  });

  it('applies scoped rules, prefix specificity, and safe clarification', () => {
    const scoped = { ...rule, area_id: 'deny', postal_prefix: 'a1-a', supported: false, service_ids: ['repair'], sourceRow: 3 };
    const longer = { ...scoped, area_id: 'allow', postal_prefix: 'A1A2B', supported: true, sourceRow: 4 };
    expect(evaluateCoverage([rule, scoped, longer], 'repair', location)).toMatchObject({ status: 'supported', sources: [{ area_id: 'allow' }] });
    expect(evaluateCoverage([rule, scoped], 'repair', { ...location, postal_code: 'A1A' })).toMatchObject({ status: 'unsupported' });
    expect(evaluateCoverage([rule, scoped, longer], 'repair', { ...location, postal_code: 'A1A' }))
      .toMatchObject({ status: 'ambiguous', missing_fields: ['postal_code'] });
    expect(evaluateCoverage([rule, scoped], 'repair', { ...location, postal_code: undefined }))
      .toMatchObject({ status: 'ambiguous', missing_fields: ['postal_code'] });
    expect(evaluateCoverage([rule, scoped], 'different-service', location)).toMatchObject({ status: 'supported', sources: [{ area_id: 'city' }] });
    expect(evaluateCoverage([rule, { ...rule, area_id: 'conflict', supported: false }], 'repair', location).status).toBe('ambiguous');
  });

  it('binds the token to the authenticated call and publication, normalized scope, location, and expiry', async () => {
    const { app, store } = setup();
    store.serviceRecords[1]!.profile = { externalId: 'drain', sourceRow: 3 };
    await signedTool(app, 'get_business_information').expect(200);
    const result = await signedTool(app, 'resolve_service_request', { purpose: 'coverage', location, service_ids: [serviceId, 'drain-cleaning'] }).expect(200);
    expect(result.body.coverage.status).toBe('supported');
    const token: string = result.body.coverage.service_area.area_token;
    expect(token).not.toContain('Example City');
    const binding = { businessId, versionId, revision: 1, callId: 'call-test', serviceIds: ['drain-cleaning', serviceId],
      location: { ...location, city: 'example city', postal_code: 'a1a-2b2' } };
    expect(verifyAreaToken(token, secret, binding, now())).toBe(true);
    for (const changed of [{ businessId: 'other' }, { callId: 'other-call' }, { revision: 2 }, { serviceIds: [serviceId] },
      { location: { ...location, city: 'Another City' } }]) {
      expect(verifyAreaToken(token, secret, { ...binding, ...changed }, now())).toBe(false);
    }
    expect(verifyAreaToken(token, secret, binding, new Date(now().getTime() + 300_000))).toBe(false);
    expect(verifyAreaToken(token.replace(/\.[A-Za-z0-9_-]{43}$/, '.' + 'a'.repeat(43)), secret, binding, now())).toBe(false);
  });
});
