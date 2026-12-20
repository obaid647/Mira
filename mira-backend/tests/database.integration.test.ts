import { verifyAppointmentUpgrade } from './appointment-upgrade.js';
import { appointmentWorkflowTests } from './appointment-workflow.database.js';
import { afterAll, beforeAll, beforeEach, describe, it, expect, vi } from 'vitest';
import EmbeddedPostgres from 'embedded-postgres';
import { Pool } from 'pg';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { Prisma } from '../src/generated/prisma/client.js';
import { createDatabase, connectionOptions } from '../src/config/database.js';
import { createStore } from '../src/config/store.js';
import { AppointmentService } from '../src/modules/appointments/appointment.service.js';
import { PostgresBookingLock } from '../src/modules/appointments/booking-lock.js';
import { demoBusiness, demoServices } from '../prisma/demo-data.js';
import { testEnv, booking, callBooking, FakeCalendar, now, signedTool } from './helpers.js';
import { retellBookingPrefix } from '../src/utils/identity.js';
import { createLogger } from '../src/utils/logger.js';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { GoogleConnectionService } from '../src/integrations/google-calendar/oauth.service.js';
import { GOOGLE_SCOPES, type GoogleOAuthProvider } from '../src/integrations/google-calendar/oauth.provider.js';
import { TokenEncryption } from '../src/integrations/google-calendar/encryption.js';
import { secretHash } from '../src/middleware/auth.js';
import { CalendarWriteError } from '../src/integrations/google-calendar/calendar.errors.js';
import type { BookingLock } from '../src/types/domain.js';
import { AppError } from '../src/utils/errors.js';
import { ConfigurationService } from '../src/modules/configuration/configuration.service.js';
import { fixtureRows, makeWorkbook, makeKnowledge } from './fixtures/configuration.js';
import { KnowledgeRepository } from '../src/modules/knowledge/knowledge.repository.js';
import { pricingRows } from './fixtures/pricing.js';
import { estimateResponse } from '../src/modules/pricing/pricing.schema.js';

describe('Real PostgreSQL migrations and concurrency', () => {
  let embedded: EmbeddedPostgres | undefined, admin: Pool | undefined;
  let embeddedDirectory: string | undefined;
  let disposableDatabaseUrl: string;
  let db1: ReturnType<typeof createDatabase>, db2: ReturnType<typeof createDatabase>;
  const schema = 'mira_test_' + randomUUID().replaceAll('-', '');
  beforeAll(async () => {
    let url = process.env.TEST_DATABASE_URL;
    if (!url) {
      await mkdir('.cache', { recursive: true });
      const dir = await mkdtemp(resolve('.cache/pg-'));
      if (!dir.startsWith(resolve('.cache') + '\\') && !dir.startsWith(resolve('.cache') + '/')) throw new Error('Test cluster must remain inside .cache');
      const listener = createServer(); await new Promise<void>(r => listener.listen(0, '127.0.0.1', r));
      const port = (listener.address() as { port: number }).port; await new Promise<void>((r, reject) => listener.close(e => e ? reject(e) : r()));
      embeddedDirectory = dir;
      embedded = new EmbeddedPostgres({ databaseDir: dir, user: 'postgres', password: randomUUID(), port, persistent: false, onLog: () => {}, onError: () => {} });
      await embedded.initialise(); await embedded.start();
      const client = embedded.getPgClient('postgres', '127.0.0.1');
      // getPgClient owns the generated password; do not output it.
      const cfg = (client as unknown as { connectionParameters: { user: string; password: string; port: number } }).connectionParameters;
      url = `postgresql://${cfg.user}:${encodeURIComponent(cfg.password)}@127.0.0.1:${cfg.port}/postgres`;
    }
    const ssl = process.env.TEST_DATABASE_URL ? process.env.DATABASE_SSL !== 'false' : false;
    const target = new URL(url); target.searchParams.set('schema', schema);
    disposableDatabaseUrl = target.toString();
    const env = { ...testEnv(), DATABASE_URL: disposableDatabaseUrl, DATABASE_SSL: ssl, DATABASE_CA_BASE64: process.env.DATABASE_CA_BASE64 };
    admin = new Pool(connectionOptions(env)); await admin.query(`CREATE SCHEMA "${schema}"`);
    // Exercise the actual committed Prisma migrations, not a mock or db push.
    await promisify(execFile)(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], { env: { ...process.env, DIRECT_URL: target.toString(), DATABASE_URL: target.toString() }, timeout: 60000, windowsHide: true });
    await promisify(execFile)(process.execPath,['node_modules/prisma/build/index.js','migrate','status'],{
      env:{...process.env,DIRECT_URL:target.toString(),DATABASE_URL:target.toString()},timeout:60000,windowsHide:true});
    db1 = createDatabase(env); db2 = createDatabase(env);
    const b = demoBusiness('demo-business', 'integration-calendar', 'agent-demo');
    await db1.prisma.business.create({ data: { ...b, operatingHours: b.operatingHours as unknown as Prisma.InputJsonObject } });
    await db1.prisma.googleCalendarConnection.create({ data: { businessId: b.id, googleSubject: 'integration-subject', selectedCalendarId: 'integration-calendar', status: 'CONNECTED', scopes: [] } });
    await db1.prisma.service.createMany({ data: demoServices() });
  }, 90000);
  beforeEach(async () => {
    await db1.prisma.$transaction([db1.prisma.smsProviderEvent.deleteMany(), db1.prisma.smsNotification.deleteMany(),
      db1.prisma.smsConsent.deleteMany(), db1.prisma.smsInboundEvent.deleteMany(), db1.prisma.smsSenderSuppression.deleteMany(),
      db1.prisma.followUpHistory.deleteMany(), db1.prisma.followUpService.deleteMany(), db1.prisma.staffFollowUp.deleteMany(),
      db1.prisma.leadService.deleteMany(), db1.prisma.lead.deleteMany(), db1.prisma.callClassification.deleteMany(),
      db1.prisma.appointmentChange.deleteMany(),db1.prisma.appointmentServiceItem.deleteMany(),
      db1.prisma.appointmentAction.deleteMany(),db1.prisma.appointmentSlot.deleteMany(),db1.prisma.appointmentVerification.deleteMany(),
      db1.prisma.estimateLine.deleteMany(), db1.prisma.estimate.deleteMany(),
      db1.prisma.pricingContext.deleteMany(), db1.prisma.callLog.deleteMany(),
      db1.prisma.webhookReceipt.deleteMany(), db1.prisma.appointment.deleteMany(),
      db1.prisma.bookingAttempt.deleteMany(), db1.prisma.customer.deleteMany()]);
    await db1.prisma.googleOAuthState.deleteMany(); await db1.prisma.businessApiKey.deleteMany(); await db1.prisma.businessPhoneNumber.deleteMany();
    await db1.prisma.googleCalendarConnection.deleteMany({ where: { businessId: { not: 'demo-business' } } });
  });
  afterAll(async () => {
    if (db1) await db1.close(); if (db2) await db2.close();
    if (admin) { try { await admin.query(`DROP SCHEMA "${schema}" CASCADE`); } finally { await admin.end(); } }
    if (embedded) {
      const stopped = embedded.stop();
      if (process.platform === 'win32' && process.arch === 'x64' && embeddedDirectory) {
        // taskkill used by embedded-postgres can be denied in restricted Windows sessions.
        const control = resolve('node_modules/@embedded-postgres/windows-x64/native/bin/pg_ctl.exe');
        await promisify(execFile)(control, ['stop', '-D', embeddedDirectory, '-m', 'fast', '-w', '-t', '15'],
          { timeout: 20000, windowsHide: true }).catch(() => { /* The normal stop may already have completed. */ });
      }
      await stopped;
    }
  }, 30000);
  function services() {
    const calendar = new FakeCalendar();
    const store1 = createStore(db1.prisma), store2 = createStore(db2.prisma);
    return { calendar, store1, store2, a: new AppointmentService(store1, calendar, new PostgresBookingLock(db1.lockPool, 2000), now), b: new AppointmentService(store2, calendar, new PostgresBookingLock(db2.lockPool, 2000), now) };
  }
  it('does not treat an internal booking boolean as customer consent', async () => {
    const { a, b } = services();
    const input = booking();
    await expect(a.create({ ...input, sms_consent: true } as typeof input)).rejects.toThrow();
    const [first, second] = await Promise.all([a.create(input), b.create(input)]);
    expect(first.appointment_id).toBe(second.appointment_id);
    expect(await db1.prisma.smsNotification.count()).toBe(0);
  });
  it('connects and persists normalized business-specific records', async () => { const { a, store1 } = services(); await store1.ping(); const r = await a.create(booking()); expect(r.status).toBe('confirmed'); expect(await db1.prisma.customer.count()).toBe(1); expect(await db1.prisma.appointment.count()).toBe(1); expect((await db2.prisma.customer.findFirst())!.phoneNumber).toBe('+15195550123'); });
  it('serializes conflicting attempts across independent connections', async () => { const { a, b, calendar } = services(); const result = await Promise.allSettled([a.create(booking()), b.create(booking({ booking_request_id: 'other' }))]); expect(result.filter(r => r.status === 'fulfilled')).toHaveLength(1); expect(calendar.inserts).toBe(1); expect(await db1.prisma.appointment.count()).toBe(1); });
  it('deduplicates simultaneous retries across connections', async () => { const { a, b, calendar } = services(); const [first, second] = await Promise.all([a.create(booking()), b.create(booking())]); expect(first.appointment_id).toBe(second.appointment_id); expect(calendar.inserts).toBe(1); });
  it('allocates one server-owned call attempt across independent connections despite different supplied IDs', async () => {
    const { a, b, calendar } = services();
    const context = { callId: 'call-concurrent', agentId: 'agent-demo' };
    const [first, second] = await Promise.all([a.create({ ...callBooking({ booking_request_id: 'model-one' }), business_id: 'demo-business' }, context), b.create({ ...callBooking({ booking_request_id: 'model-two' }), business_id: 'demo-business' }, context)]);
    expect(first.appointment_id).toBe(second.appointment_id);
    expect(first.booking_request_id).toBe(retellBookingPrefix('demo-business', context.callId) + '1');
    expect(await db1.prisma.bookingAttempt.count()).toBe(1);
    expect(await db2.prisma.appointment.count()).toBe(1); expect(calendar.inserts).toBe(1);
  });
  it('persists the failed attempt counter and advances it on another connection only for changed details', async () => {
    const { a, b, calendar } = services();
    const context = { callId: 'call-counter', agentId: 'agent-demo' };
    calendar.busyIntervals.push({ start: new Date('2026-10-12T09:00:00-04:00'), end: new Date('2026-10-12T10:00:00-04:00') });
    await expect(a.create({ ...callBooking(), business_id: 'demo-business' }, context)).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
    await expect(b.create({ ...callBooking({ booking_request_id: 'ignored' }), business_id: 'demo-business' }, context)).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
    expect(await db2.prisma.bookingAttempt.count()).toBe(1);
    const result = await b.create({ ...callBooking({ appointment_start: '2026-10-12T11:00:00-04:00' }), business_id: 'demo-business' }, context);
    expect(result.booking_request_id).toBe(retellBookingPrefix('demo-business', context.callId) + '2');
    expect(await db1.prisma.bookingAttempt.count()).toBe(2); expect(calendar.inserts).toBe(1);
  });
  it('recovers the same server-owned ID after a post-insert database failure through a new connection', async () => {
    const { a, b, store1, calendar } = services();
    const context = { callId: 'call-save-failure', agentId: 'agent-demo' };
    vi.spyOn(store1, 'confirm').mockRejectedValueOnce(new Error('injected failure'));
    await expect(a.create({ ...callBooking(), business_id: 'demo-business' }, context)).rejects.toMatchObject({ code: 'BOOKING_RECONCILIATION_REQUIRED' });
    const result = await b.create({ ...callBooking({ booking_request_id: 'invented-after-failure' }), business_id: 'demo-business' }, context);
    expect(result.booking_request_id).toBe(retellBookingPrefix('demo-business', context.callId) + '1');
    expect(await db1.prisma.bookingAttempt.count()).toBe(1); expect(calendar.inserts).toBe(1);
  });
  it('recovers a database-save failure after a real persisted journal and fake Calendar insertion', async () => { const { a, b, store1, calendar } = services(); vi.spyOn(store1, 'confirm').mockRejectedValueOnce(new Error('injected failure')); await expect(a.create(booking())).rejects.toMatchObject({ code: 'BOOKING_RECONCILIATION_REQUIRED' }); expect((await db1.prisma.bookingAttempt.findFirst())!.state).toBe('INSERTING'); await b.reconcile((await createStore(db2.prisma).unresolved('demo-business'))[0]!); expect(await db1.prisma.appointment.count()).toBe(1); expect(calendar.inserts).toBe(1); });
  it('persists webhook receipts, out-of-order summaries and appointment association', async () => { const { store1, store2, a } = services(); await a.create({ ...callBooking(), business_id: 'demo-business' }, { callId: 'call-db', agentId: 'agent-demo' }); const analyzed = { event: 'call_analyzed' as const, businessId: 'demo-business', callId: 'call-db', status: 'ended', rank: 3, summary: 'Sample completed booking' }; await Promise.all([store1.recordWebhook(analyzed), store2.recordWebhook(analyzed)]); await store1.recordWebhook({ ...analyzed, event: 'call_started', rank: 1, status: 'ongoing', summary: undefined }); const call = await db1.prisma.callLog.findUniqueOrThrow({ where: { retellCallId: 'call-db' } }); expect(call.callStatus).toBe('ended'); expect(call.callSummary).toBe(analyzed.summary); expect(call.appointmentId).toBeTruthy(); expect(call.transcript).toBeNull(); expect(await db1.prisma.webhookReceipt.count()).toBe(2); });
  it('rejects cross-business foreign keys and duplicate customer phone numbers', async () => { await db1.prisma.customer.create({ data: { id: 'customer-one', businessId: 'demo-business', name: 'Sample', phoneNumber: '+15195550123' } }); await expect(db1.prisma.customer.create({ data: { businessId: 'demo-business', name: 'Other', phoneNumber: '+15195550123' } })).rejects.toThrow(); const other = demoBusiness('other'); await db1.prisma.business.upsert({ where: { id: other.id }, create: { ...other, operatingHours: other.operatingHours as unknown as Prisma.InputJsonObject }, update: {} }); await expect(db1.prisma.lead.create({ data: { businessId: 'other', customerId: 'customer-one', serviceRequested: 'repair', notes: 'sample', leadRequestId: 'bad-foreign-key', fingerprint: 'sample' } })).rejects.toThrow(); });

  const oauthEnv = () => ({ ...testEnv(), GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret', GOOGLE_TOKEN_ENCRYPTION_KEYS: JSON.stringify({ v1: Buffer.alloc(32, 7).toString('base64') }), GOOGLE_TOKEN_ACTIVE_KEY_ID: 'v1' });
  async function tenant(id: string) {
    const b = demoBusiness(id, null, 'agent-' + id);
    await db1.prisma.business.upsert({ where: { id }, create: { ...b, operatingHours: b.operatingHours as unknown as Prisma.InputJsonObject }, update: {} });
    await db1.prisma.googleCalendarConnection.create({ data: { businessId: id, scopes: [] } });
    for (const s of demoServices(id)) await db1.prisma.service.upsert({ where: { id: s.id }, create: s, update: {} });
    return b;
  }
  function oauth() {
    let clock = now();
    const provider = {
      authorizationUrl: vi.fn((state: string, challenge: string, nonce: string) => `https://accounts.google.com/consent?state=${state}&challenge=${challenge}&nonce=${nonce}`),
      exchange: vi.fn(async (code: string) => ({ subject: 'subject-' + code, email: code + '@example.test', scopes: GOOGLE_SCOPES, refreshToken: 'refresh-' + code })),
      calendars: vi.fn(async () => ({ calendars: [{ id: 'calendar-a', name: 'Calendar', timezone: 'America/Toronto' }], nextPageToken: null })),
      calendar: vi.fn(async (_refresh: string, id: string) => ({ id: id === 'primary' ? 'calendar-a' : id, name: 'Calendar', timezone: 'America/Toronto' })),
      revoke: vi.fn(async () => {}),
    } satisfies GoogleOAuthProvider;
    const lock = new PostgresBookingLock(db1.lockPool, 2000);
    const service = new GoogleConnectionService(db1.prisma, lock, provider, oauthEnv(), () => clock);
    const principal = { credentialId: 'operator', businessId: null, permissions: ['operator' as const] };
    const start = async (id: string) => new URL((await service.connect(id, principal)).authorization_url).searchParams.get('state')!;
    return { provider, service, start, advance: () => { clock = new Date(clock.getTime() + 600001); } };
  }
  it('claims OAuth state once across concurrent callbacks and encrypts credentials with tenant binding', async () => {
    await tenant('oauth-a'); const { service, start, provider } = oauth(); const state = await start('oauth-a');
    const saved = await db1.prisma.googleOAuthState.findUniqueOrThrow({ where: { stateHash: secretHash(state) } });
    expect(saved.stateHash).not.toBe(state); expect(saved.encryptedVerifier).not.toContain(provider.authorizationUrl.mock.calls[0]![1]);
    const callbacks = await Promise.allSettled([service.callback(state, 'a'), service.callback(state, 'a')]);
    expect(callbacks.filter(r => r.status === 'fulfilled')).toHaveLength(1); expect(provider.exchange).toHaveBeenCalledTimes(1);
    const c = await db1.prisma.googleCalendarConnection.findUniqueOrThrow({ where: { businessId: 'oauth-a' } });
    expect(c.status).toBe('NOT_SELECTED'); expect(c.encryptedToken).not.toContain('refresh-a');
    expect(new TokenEncryption(oauthEnv()).decrypt(c.encryptedToken!, 'oauth-a', c.id)).toBe('refresh-a');
    expect(() => new TokenEncryption(oauthEnv()).decrypt(c.encryptedToken!, 'oauth-b', c.id)).toThrow();
    await expect(service.callback(state, 'a')).rejects.toMatchObject({ code: 'INVALID_OAUTH_STATE' });
    await service.select('oauth-a', 'primary'); expect((await service.status('oauth-a')).calendar_id).toBe('calendar-a');
  });
  it('rejects expired, superseded, denied and revoked-issuer OAuth links without publishing credentials', async () => {
    await tenant('oauth-a'); const { service, start, advance } = oauth();
    let state = await start('oauth-a'); advance(); await expect(service.callback(state, 'a')).rejects.toMatchObject({ code: 'INVALID_OAUTH_STATE' });
    state = await start('oauth-a'); await start('oauth-a'); await expect(service.callback(state, 'a')).rejects.toMatchObject({ code: 'INVALID_OAUTH_STATE' });
    state = await start('oauth-a'); await expect(service.callback(state, undefined, true)).rejects.toMatchObject({ code: 'GOOGLE_CONSENT_REQUIRED' });
    const key = await db1.prisma.businessApiKey.create({ data: { businessId: 'oauth-a', label: 'management', kind: 'management', secretHash: secretHash('key') } });
    state = new URL((await service.connect('oauth-a', { businessId: 'oauth-a', credentialId: key.id, permissions: ['management'] })).authorization_url).searchParams.get('state')!;
    await db1.prisma.businessApiKey.update({ where: { id: key.id }, data: { revokedAt: now() } });
    await expect(service.callback(state, 'a')).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect((await service.status('oauth-a')).status).toBe('DISCONNECTED');
  });
  it('keeps working credentials when permissions or offline access are missing and rejects stale versions', async () => {
    await tenant('oauth-a'); const { service, start, provider } = oauth();
    await service.callback(await start('oauth-a'), 'a'); await service.select('oauth-a', 'primary');
    const original = (await db1.prisma.googleCalendarConnection.findUniqueOrThrow({ where: { businessId: 'oauth-a' } })).encryptedToken;
    provider.exchange.mockResolvedValueOnce({ subject: 'subject-a', email: 'a@example.test', scopes: [], refreshToken: 'replacement' });
    await expect(service.callback(await start('oauth-a'), 'a')).rejects.toMatchObject({ code: 'GOOGLE_PERMISSIONS_REQUIRED' });
    provider.exchange.mockResolvedValueOnce({ subject: 'subject-b', email: 'b@example.test', scopes: GOOGLE_SCOPES, refreshToken: undefined as unknown as string });
    await expect(service.callback(await start('oauth-a'), 'b')).rejects.toMatchObject({ code: 'GOOGLE_RECONNECT_REQUIRED' });
    expect((await db1.prisma.googleCalendarConnection.findUniqueOrThrow({ where: { businessId: 'oauth-a' } })).encryptedToken).toBe(original);
    provider.calendar.mockRejectedValueOnce(new Error('temporary provider outage'));
    await expect(service.callback(await start('oauth-a'), 'a')).rejects.toMatchObject({ code: 'CALENDAR_UNAVAILABLE' });
    expect((await service.status('oauth-a')).calendar_id).toBe('calendar-a');
    expect((await db1.prisma.googleCalendarConnection.findUniqueOrThrow({ where: { businessId: 'oauth-a' } })).encryptedToken).toBe(original);
    const stale = await start('oauth-a'); await service.select('oauth-a', 'calendar-a');
    await expect(service.callback(stale, 'a')).rejects.toMatchObject({ code: 'CALENDAR_CONNECTION_CONFLICT' });
  });
  it('enforces exclusive accounts and calendars across businesses at the database boundary', async () => {
    await tenant('oauth-a'); await tenant('oauth-b'); const { service, start } = oauth();
    await service.callback(await start('oauth-a'), 'a'); await service.select('oauth-a', 'primary');
    await expect(service.callback(await start('oauth-b'), 'a')).rejects.toMatchObject({ code: 'P2002' });
    await service.callback(await start('oauth-b'), 'b');
    await expect(service.select('oauth-b', 'primary')).rejects.toMatchObject({ code: 'P2002' });
    expect((await service.status('oauth-b')).status).toBe('NOT_SELECTED');
  });
  it('disables immediately on failed revocation, invalidates OAuth links and isolates another business', async () => {
    await tenant('oauth-a'); await tenant('oauth-b'); const { service, start, provider } = oauth();
    await service.callback(await start('oauth-a'), 'a'); await service.select('oauth-a', 'calendar-a');
    await service.callback(await start('oauth-b'), 'b'); await service.select('oauth-b', 'calendar-b');
    const state = await start('oauth-a'); provider.revoke.mockRejectedValueOnce(new Error('provider private value'));
    await expect(service.disconnect('oauth-a')).rejects.toMatchObject({ code: 'GOOGLE_REVOCATION_PENDING' });
    expect((await service.status('oauth-a')).status).toBe('REVOCATION_PENDING');
    expect((await createStore(db1.prisma).business('oauth-a'))!.calendarId).toBeNull();
    expect((await service.status('oauth-b')).status).toBe('CONNECTED');
    await expect(service.connect('oauth-a', { credentialId: 'operator', businessId: null, permissions: ['operator'] })).rejects.toMatchObject({ code: 'CALENDAR_CONNECTION_CONFLICT' });
    await expect(service.callback(state, 'a')).rejects.toMatchObject({ code: 'INVALID_OAUTH_STATE' });
    await service.disconnect('oauth-a'); expect((await service.status('oauth-a')).status).toBe('DISCONNECTED');
    expect((await db1.prisma.googleCalendarConnection.findUniqueOrThrow({ where: { businessId: 'oauth-a' } })).encryptedToken).toBeNull();
    await service.callback(await start('oauth-a'), 'a'); expect((await service.status('oauth-a')).status).toBe('CONNECTED');
  });
  it('provisions through the operator API while preventing credential and configuration disclosure', async () => {
    const { provider } = oauth(), env = oauthEnv();
    const app = createApp({ env, db: db1.prisma, store: createStore(db1.prisma), lock: new PostgresBookingLock(db1.lockPool, 2000), calendar: new FakeCalendar(), logger: createLogger('silent'), googleOAuth: provider, now });
    const source = demoBusiness('operator-created'), { calendarId: _cal, retellAgentId: _agent, ...input } = source;
    await request(app).post('/api/operator/businesses').send(input).expect(401);
    const exists = await db1.prisma.business.findUnique({ where: { id: input.id } });
    if (!exists) await request(app).post('/api/operator/businesses').set('x-operator-key', env.OPERATOR_API_KEY).send(input).expect(201);
    const route = '/api/operator/businesses/operator-created/api-keys';
    const issued = await request(app).post(route).set('x-operator-key', env.OPERATOR_API_KEY).send({ label: 'calendar', kind: 'management' }).expect(201);
    const secret = issued.body.secret as string;
    expect(secret.length).toBeGreaterThanOrEqual(43);
    const replacement = await request(app).post(route).set('x-operator-key', env.OPERATOR_API_KEY).send({ label: 'replacement', kind: 'management' }).expect(201);
    const listed = await request(app).get(route).set('x-operator-key', env.OPERATOR_API_KEY).expect(200);
    expect(JSON.stringify(listed.body)).not.toContain(secret); expect(JSON.stringify(listed.body)).not.toContain(secretHash(secret));
    await request(app).get('/api/operator/businesses').set('x-api-key', secret).expect(401);
    await request(app).post('/api/retell/get-business-information').set('x-api-key', secret).send({ business_id: 'operator-created' }).expect(401);
    await request(app).get('/api/businesses/demo-business/google-calendar').set('x-api-key', secret).expect(401);
    await request(app).get('/api/businesses/operator-created/google-calendar').set('x-api-key', secret).expect(200);
    const connect = await request(app).post('/api/businesses/operator-created/google-calendar/connect').set('x-api-key', secret).expect(200);
    const state = new URL(connect.body.authorization_url).searchParams.get('state');
    await request(app).delete(route + '/' + issued.body.id).set('x-operator-key', env.OPERATOR_API_KEY).expect(204);
    await request(app).get('/api/oauth/google/callback').query({ state, code: 'a' }).expect(400);
    await request(app).get('/api/businesses/operator-created/google-calendar').set('x-api-key', secret).expect(401);
    await request(app).get('/api/businesses/operator-created/google-calendar').set('x-api-key', replacement.body.secret).expect(200);
  });
  it('deduplicates equal booking IDs within each tenant without coupling independent calendars', async () => {
    await tenant('tenant-a'); await tenant('tenant-b');
    for (const id of ['tenant-a', 'tenant-b']) await db1.prisma.googleCalendarConnection.update({ where: { businessId: id }, data: { googleSubject: id, selectedCalendarId: 'calendar-' + id, status: 'CONNECTED' } });
    const { a, b, calendar } = services();
    const inputs = ['tenant-a', 'tenant-b'].map(id => booking({ business_id: id, service_id: id + ':pipe-repair' }));
    const first = await Promise.all([a.create(inputs[0]!), b.create(inputs[1]!)]);
    expect(first[0]!.appointment_id).not.toBe(first[1]!.appointment_id); expect(calendar.inserts).toBe(2);
    expect((await a.create(inputs[0]!)).appointment_id).toBe(first[0]!.appointment_id);
    expect((await b.create(inputs[1]!)).appointment_id).toBe(first[1]!.appointment_id);
    expect(await db1.prisma.customer.count()).toBe(2);
    expect(await createStore(db1.prisma).appointment(inputs[0]!.booking_request_id, 'missing')).toBeNull();
  });
  it('blocks account/calendar changes around unresolved bookings and resumes recovery only on the original connection', async () => {
    await tenant('oauth-a'); const { service, start } = oauth();
    await service.callback(await start('oauth-a'), 'a'); await service.select('oauth-a', 'calendar-a');
    const store = createStore(db1.prisma), calendar = new FakeCalendar(), insert = calendar.insert.bind(calendar);
    vi.spyOn(calendar, 'insert').mockImplementationOnce(async (...args) => { await insert(...args); throw new CalendarWriteError(false); });
    const appointments = new AppointmentService(store, calendar, new PostgresBookingLock(db1.lockPool, 2000), now);
    await expect(appointments.create(booking({ business_id: 'oauth-a', service_id: 'oauth-a:pipe-repair' }))).rejects.toMatchObject({ code: 'BOOKING_RECONCILIATION_REQUIRED' });
    const attempt = (await store.unresolved('oauth-a'))[0]!;
    await expect(service.select('oauth-a', 'calendar-new')).rejects.toMatchObject({ code: 'CALENDAR_CONNECTION_CONFLICT' });
    await expect(service.callback(await start('oauth-a'), 'b')).rejects.toMatchObject({ code: 'CALENDAR_CONNECTION_CONFLICT' });
    await service.disconnect('oauth-a'); await expect(appointments.reconcile(attempt)).rejects.toMatchObject({ code: 'BOOKING_RECONCILIATION_REQUIRED' });
    await service.callback(await start('oauth-a'), 'a'); await appointments.reconcile(attempt);
    expect(calendar.inserts).toBe(1); expect((await store.appointment(attempt.bookingRequestId, 'oauth-a'))?.businessId).toBe('oauth-a');
  });
  it('permits actual overlapping execution on independent business calendars using one lock session per booking', async () => {
    await tenant('parallel-a'); await tenant('parallel-b');
    for (const id of ['parallel-a', 'parallel-b']) await db1.prisma.googleCalendarConnection.update({ where: { businessId: id }, data: { googleSubject: id, selectedCalendarId: id, status: 'CONNECTED' } });
    const { a, b, calendar } = services(), busy = calendar.busy.bind(calendar);
    let entered = 0, release!: () => void, bothEntered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), both = new Promise<void>(resolve => { bothEntered = resolve; });
    vi.spyOn(calendar, 'busy').mockImplementation(async (...args) => { if (++entered === 2) bothEntered(); await gate; return busy(...args); });
    const operations = Promise.allSettled([a.create(booking({ business_id: 'parallel-a', service_id: 'parallel-a:pipe-repair' })), b.create(booking({ business_id: 'parallel-b', service_id: 'parallel-b:pipe-repair' }))]);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([both, new Promise<never>((_resolve, reject) => { timeout = setTimeout(() => reject(new Error('Independent calendars were serialized')), 3000); })]); }
    finally { clearTimeout(timeout); release(); }
    expect((await operations).every(result => result.status === 'fulfilled')).toBe(true);
  });
  it('waits for an in-flight booking before disabling and revoking its connection', async () => {
    await tenant('oauth-a'); const { service, start, provider } = oauth();
    await service.callback(await start('oauth-a'), 'a'); await service.select('oauth-a', 'calendar-a');
    const store = createStore(db1.prisma), calendar = new FakeCalendar(), insert = calendar.insert.bind(calendar);
    let entered!: () => void, release!: () => void;
    const entering = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(calendar, 'insert').mockImplementationOnce(async (...args) => { entered(); await gate; return insert(...args); });
    const appointments = new AppointmentService(store, calendar, new PostgresBookingLock(db2.lockPool, 2000), now);
    const bookingOperation = appointments.create(booking({ business_id: 'oauth-a', service_id: 'oauth-a:pipe-repair' }));
    await entering;
    const disconnecting = service.disconnect('oauth-a');
    try { await new Promise(resolve => setTimeout(resolve, 100)); expect(provider.revoke).not.toHaveBeenCalled(); }
    finally { release(); }
    expect((await bookingOperation).status).toBe('confirmed'); await disconnecting;
    expect((await service.status('oauth-a')).status).toBe('DISCONNECTED'); expect(provider.revoke).toHaveBeenCalledOnce();
  });
  it('stops connection mutations after lock loss and retains an unfinished revocation for retry', async () => {
    await tenant('oauth-a'); const { service, start, provider } = oauth();
    await service.callback(await start('oauth-a'), 'a'); await service.select('oauth-a', 'calendar-a');
    let held = true;
    const assertHeld = () => { if (!held) throw new AppError('BOOKING_RECONCILIATION_REQUIRED', 'Lock lost.', 503); };
    const lock: BookingLock = {
      withLock: async (_id, fn) => fn(assertHeld),
      withBusinessLock: async (_id, fn) => fn(assertHeld, async (_calendarId, operation) => operation(assertHeld)),
    };
    const guarded = new GoogleConnectionService(db1.prisma, lock, provider, oauthEnv(), now);
    provider.calendar.mockImplementationOnce(async () => { held = false; return { id: 'wrong-calendar', name: 'Wrong', timezone: null as unknown as string }; });
    await expect(guarded.select('oauth-a', 'wrong-calendar')).rejects.toMatchObject({ code: 'BOOKING_RECONCILIATION_REQUIRED' });
    expect((await service.status('oauth-a')).calendar_id).toBe('calendar-a');
    held = true; provider.revoke.mockImplementationOnce(async () => { held = false; });
    await expect(guarded.disconnect('oauth-a')).rejects.toMatchObject({ code: 'BOOKING_RECONCILIATION_REQUIRED' });
    const pending = await db1.prisma.googleCalendarConnection.findUniqueOrThrow({ where: { businessId: 'oauth-a' } });
    expect(pending.status).toBe('REVOCATION_PENDING'); expect(pending.encryptedToken).toBeTruthy();
    held = true; await guarded.disconnect('oauth-a'); expect((await service.status('oauth-a')).status).toBe('DISCONNECTED');
  });
  it('serves verified tools for two unrelated businesses and invalidates call context across rollback', async () => {
    const painting = 'configuration-painting', bicycle = 'configuration-bicycle';
    await tenant(painting); await tenant(bicycle);
    for (const businessId of [painting, bicycle]) {
      await db1.prisma.business.update({ where: { id: businessId }, data: { retellAgentId: businessId } });
      await db1.prisma.businessPhoneNumber.create({ data: { businessId, number: businessId === painting ? '+15195550190' : '+15195550191' } });
      await db1.prisma.businessApiKey.create({ data: { businessId, label: 'Test tools', kind: 'tools', secretHash: secretHash(businessId) } });
      await db1.prisma.googleCalendarConnection.update({ where: { businessId }, data: { googleSubject: businessId, selectedCalendarId: 'calendar-' + businessId, status: 'CONNECTED' } });
    }
    const lock1 = new PostgresBookingLock(db1.lockPool, 2000), lock2 = new PostgresBookingLock(db2.lockPool, 2000);
    const config = new ConfigurationService(db1.prisma, lock1, 'sandbox');
    const otherConnection = new ConfigurationService(db2.prisma, lock2, 'sandbox');
    const live = new ConfigurationService(db1.prisma, lock1, 'live');
    const stage = async (businessId: string, industry: 'painting' | 'bicycle', label: string, answer: string, revised = false) => {
      const rows = fixtureRows(industry, label, revised);
      if (industry === 'painting') {
        rows['Business Info']!.push(['service_area_check_enabled', 'true']);
        rows.Services!.push(['S002', 'Cabinet Painting', 'Paints cabinet fronts.', 'cupboards;cabinet painting;cabinets',
          'true', 'true', '', 'Standard cabinet preparation.']);
        rows['Service Areas']!.push(['A001', 'CA', 'ON', 'Example City', '', 'true', ''],
          ['A002', 'CA', 'ON', 'Example City', 'N1A', 'false', 'S002']);
      }
      const workbook = makeWorkbook(rows);
      const docx = await makeKnowledge(label + '-kb', answer);
      const batch = await config.stage(businessId, 'operator-test', workbook, docx, true);
      expect(batch.diagnostics).toEqual([]);
      expect(await otherConnection.stage(businessId, 'operator-test', workbook, docx, false)).toMatchObject({ id: batch.id, classification: 'FIXTURE' });
      return batch;
    };
    const initial = await stage(painting, 'painting', 'v1', 'Clear the walls.');
    const other = await stage(bicycle, 'bicycle', 'v1', 'Set the bicycle by the driveway.');
    const initialId = initial.version!.id, otherId = other.version!.id;
    const hashes = (batch: typeof initial) => batch.sources.map(source => source.sha256);
    const approve = (businessId: string, batch: typeof initial) =>
      config.approve(businessId, batch.version!.id, 'operator-test', 'Fixture reviewer', 'test-approval', hashes(batch));
    const areaSecret = 'test-area-signing-secret-for-fixtures';
    const env = { ...testEnv(), AREA_TOKEN_SECRET: areaSecret };
    const buildApp = (database: typeof db1, lock: BookingLock, appEnv = env) => createApp({ env: appEnv, store: createStore(database.prisma),
      db: database.prisma, lock, calendar: new FakeCalendar(), logger: createLogger('silent'), now });
    const app = buildApp(db1, lock1), peer = buildApp(db2, lock2);
    const send = (businessId: string, name: string, args: object = {}, overrides: { key?: string; call?: object; app?: typeof app } = {}) => signedTool(overrides.app ?? app, name, args, {
      key: overrides.key ?? businessId, call: { agent_id: businessId, call_id: businessId, call_type: 'phone_call', direction: 'inbound',
        to_number: businessId === painting ? '+15195550190' : '+15195550191', ...overrides.call },
    });
    await send(painting, 'get_business_information').expect(503);
    await expect(config.preview(bicycle, initial.id)).rejects.toMatchObject({ code: 'CONFIGURATION_NOT_FOUND' });
    await expect(config.activate(bicycle, initialId, null, 'operator-test', 'PUBLISH')).rejects.toMatchObject({ code: 'CONFIGURATION_NOT_FOUND' });
    await expect(config.activate(painting, initialId, null, 'operator-test', 'PUBLISH')).rejects.toMatchObject({ code: 'CONFIGURATION_NOT_APPROVED' });
    await expect(config.approve(painting, initialId, 'operator-test', 'Fixture reviewer', 'evidence', hashes(other))).rejects.toMatchObject({ code: 'APPROVAL_SOURCE_MISMATCH' });
    await expect(live.approve(painting, initialId, 'operator-test', 'Fixture reviewer', 'evidence', hashes(initial))).rejects.toMatchObject({ code: 'FIXTURE_CONFIGURATION' });
    await approve(painting, initial); await approve(bicycle, other);
    await expect(live.activate(painting, initialId, null, 'operator-test', 'PUBLISH')).rejects.toMatchObject({ code: 'FIXTURE_CONFIGURATION' });
    await config.activate(painting, initialId, null, 'operator-test', 'PUBLISH');
    await config.activate(bicycle, otherId, null, 'operator-test', 'PUBLISH');
    expect((await config.activate(painting, initialId, null, 'operator-test', 'PUBLISH')).changed).toBe(false);

    const paintingInfo = await send(painting, 'get_business_information').expect(200);
    const bikeInfo = await send(bicycle, 'get_business_information').expect(200);
    expect(paintingInfo.body).toMatchObject({ timezone: 'America/Toronto',
      capabilities: { direct_booking: false, lead_capture: true, estimates: true, knowledge_search: true, service_area_check: true } });
    expect(bikeInfo.body).toMatchObject({ timezone: 'America/Vancouver',
      capabilities: { direct_booking: true, lead_capture: false, estimates: false, knowledge_search: true, service_area_check: false } });
    await send(painting, 'get_business_information', {}, { app: buildApp(db1, lock1, { ...env, CONFIGURATION_ENVIRONMENT: 'live' }) }).expect(503);
    await send(painting, 'get_business_information', { fact: 'hours' }, { call: { call_id: 'new-fact-call' } }).expect(409);
    expect((await send(painting, 'get_business_information', { fact: 'hours' }).expect(200)).body)
      .toMatchObject({ status: 'verified', value: { '1': [{ open: '09:00', close: '17:00' }] }, sources: [{ sheet: 'Business Hours' }] });
    const paintService = (await send(painting, 'get_business_information', { service_query: 'bedroom repaint' }).expect(200)).body.matches[0];
    const bikeService = (await send(bicycle, 'get_business_information', { service_query: 'bike tune-up' }).expect(200)).body.matches[0];
    const cabinetService = (await send(painting, 'get_business_information', { service_query: 'cupboards' }).expect(200)).body.matches[0];
    expect(cabinetService.name).toBe('Cabinet Painting');
    expect((await send(painting, 'get_business_information', { service_query: 'I want cabinets plus walls' }).expect(200)).body)
      .toMatchObject({ status: 'supported', matches: [{ service_id: cabinetService.service_id }, { service_id: paintService.service_id }] });
    expect((await send(painting, 'get_business_information', { service_query: 'walls and deck work' }).expect(200)).body)
      .toMatchObject({ status: 'partial', matches: [{ service_id: paintService.service_id }], unresolved: [{ reason: 'unmatched' }] });
    expect(paintService).toMatchObject({ duration_minutes: null });
    expect(bikeService).toMatchObject({ duration_minutes: 30 });
    expect(paintService.service_id).not.toBe(bikeService.service_id);
    expect(bikeService).not.toHaveProperty('price');
    expect((await config.search(painting, 'FAQ01')).entries[0]?.answer).toBe('Clear the walls.');
    expect((await config.search(bicycle, 'walls')).entries).toEqual([]);
    expect((await config.search(painting, 'FAQ02')).entries).toEqual([]);
    expect((await config.search(painting, 'FAQ02', 'S001')).entries).toHaveLength(1);
    const paintIds = [paintService.service_id], bikeIds = [bikeService.service_id];
    await send(painting, 'get_business_information', { detail_field: 'inclusions', service_ids: paintIds }, { key: bicycle }).expect(401);
    await send(painting, 'get_business_information', { detail_field: 'inclusions', service_ids: paintIds }, { call: { to_number: '+15195550191' } }).expect(401);
    await send(painting, 'get_business_information', { detail_field: 'inclusions', service_ids: paintIds, business_id: bicycle }).expect(400);
    await send(bicycle, 'get_business_information', { detail_field: 'inclusions', service_ids: paintIds }).expect(404);
    expect((await send(painting, 'get_business_information', { detail_field: 'inclusions', service_ids: paintIds }).expect(200)).body)
      .toMatchObject({ configuration_version_id: initialId, details: { results: [{ facts: [{ value: 'Standard wall preparation.' }], sources: [{ sheet: 'Services', row: 2 }] }] } });
    expect((await send(bicycle, 'get_business_information', { detail_field: 'inclusions', service_ids: bikeIds }).expect(200)).body)
      .toMatchObject({ configuration_version_id: otherId, details: { results: [{ facts: [{ value: 'Safety inspection.' }] }] } });
    const preparation = { question: 'What preparation should I do?' };
    expect((await send(painting, 'get_business_information', preparation).expect(200)).body)
      .toMatchObject({ status: 'verified', knowledge_version: 'v1-kb', results: [{ answer: 'Clear the walls.', sources: [{ question_id: 'FAQ01' }] }] });
    expect((await send(bicycle, 'get_business_information', preparation).expect(200)).body.results[0].answer).toBe('Set the bicycle by the driveway.');
    await send(bicycle, 'get_business_information', { ...preparation, service_ids: paintIds }).expect(404);
    expect((await send(painting, 'get_business_information', { question: 'How can I pay?' }).expect(200)).body.results[0].answer)
      .toBe('Credit cards are accepted.');
    expect((await send(painting, 'get_business_information', { question: 'What warranty is offered?' }).expect(200)).body)
      .toMatchObject({ status: 'missing', results: [{ answer: null, sources: [] }] });
    const location = { country: 'CA', region: 'ON', city: 'Example City', postal_code: 'N1A 1A1' };
    const area = (await send(painting, 'get_business_information', { location, service_ids: paintIds }).expect(200)).body.coverage;
    expect(area).toMatchObject({ status: 'supported', sources: [{ sheet: 'Service Areas', area_id: 'A001' }] });
    expect((await send(painting, 'get_business_information', { location, service_ids: [cabinetService.service_id] }).expect(200)).body.coverage)
      .toMatchObject({ status: 'unsupported' });
    expect((await send(bicycle, 'get_business_information', { location, service_ids: bikeIds }).expect(200)).body.coverage.status).toBe('unavailable');
    const gap = { service_ids: paintIds, question: 'Do you offer a warranty?' };
    await Promise.all([send(painting, 'get_business_information', gap).expect(200), send(painting, 'get_business_information', gap, { app: peer }).expect(200)]);
    await send(bicycle, 'get_business_information', gap).expect(404);
    const gapRepository = new KnowledgeRepository(db2.prisma);
    const gaps = await gapRepository.listGaps(painting, 50);
    expect(gaps.filter(g => g.questionSummary === gap.question)).toEqual([
      expect.objectContaining({ versionId: initialId, serviceId: paintService.service_id, reason: 'MISSING' }),
    ]);
    expect(await gapRepository.listGaps(bicycle, 50)).toEqual([]);
    await expect(db1.prisma.knowledgeGap.create({ data: { businessId: bicycle, versionId: otherId, serviceId: paintService.service_id,
      reason: 'MISSING', fingerprint: 'foreign-key-test' } })).rejects.toThrow();
    const operator = '/api/operator/businesses/' + painting;
    await request(app).patch(operator).set('x-operator-key', testEnv().OPERATOR_API_KEY).send({ name: 'Unapproved edit' }).expect(409);
    await request(app).post(operator + '/services').set('x-operator-key', testEnv().OPERATOR_API_KEY)
      .send({ name: 'Unapproved', description: 'Unapproved edit', aliases: [], durationMinutes: 30 }).expect(409);
    await request(app).get(operator).set('x-api-key', bicycle).expect(401);
    await expect(db1.prisma.business.update({ where: { id: bicycle }, data: { activeConfigurationId: initialId } })).rejects.toThrow();
    await send(painting, 'check_availability', { service_ids: paintIds, date: '2026-10-12' }).expect(200).expect(({body})=>expect(body.status).toBe('missing_information'));
    await send(bicycle, 'check_availability', { service_ids: paintIds, date: '2026-10-12' }).expect(404);
    const available = await send(bicycle, 'check_availability', { service_ids: bikeIds,
      location: { address: '123 Example St', country: 'CA' }, date: '2026-10-12' }).expect(200);
    const slot = available.body.available_slots[0];
    const action = { request_id: 'visit', slot_id: slot.slot_id, customer_name: 'Example Caller', customer_phone: '+15195550123' };
    const booked = await send(bicycle, 'create_appointment', action).expect(200);
    expect(booked.body.status).toBe('confirmed');
    const appointment = await db1.prisma.appointment.findUniqueOrThrow({ where: { id: booked.body.appointment_id } });
    expect(appointment).toMatchObject({ businessId: bicycle, serviceId: bikeService.service_id });
    await db1.prisma.bookingAttempt.update({ where: { businessId_bookingRequestId: {
      businessId: bicycle, bookingRequestId: appointment.bookingRequestId,
    } }, data: { state: 'INSERTING' } });
    const bikeRevision = await stage(bicycle, 'bicycle', 'v2', 'Leave the bicycle in the garage.', true);
    await approve(bicycle, bikeRevision);
    await expect(config.activate(bicycle, bikeRevision.version!.id, otherId, 'operator-test', 'PUBLISH')).rejects.toMatchObject({ code: 'UNRESOLVED_BOOKINGS' });

    const revision = await stage(painting, 'painting', 'v2', 'Move the furniture.', true);
    const competing = await stage(painting, 'painting', 'v3', 'Leave a clear entry.');
    await approve(painting, revision); await approve(painting, competing);
    const updates = await Promise.allSettled([
      config.activate(painting, revision.version!.id, initialId, 'operator-test', 'PUBLISH'),
      otherConnection.activate(painting, competing.version!.id, initialId, 'other-operator', 'PUBLISH'),
    ]);
    expect(updates.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(updates.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'STALE_CONFIGURATION' } });
    const active = (await config.activeKnowledge(painting)).id;
    await send(painting, 'get_business_information', { service_query: 'paint walls' }).expect(409);
    expect((await send(painting, 'get_business_information', {}, { call: { call_id: 'second-painting-call' } }).expect(200)).body.configuration_version_id).toBe(active);
    await config.activate(painting, initialId, active, 'operator-test', 'ROLLBACK');
    await send(painting, 'get_business_information', { service_query: 'paint walls' }).expect(409);
    expect((await send(painting, 'get_business_information').expect(200)).body.name).toBe('Example Painting');
    expect((await config.search(painting, 'FAQ01')).entries[0]?.answer).toBe('Clear the walls.');
    expect((await send(painting, 'get_business_information', { service_query: 'paint walls' }).expect(200)).body.matches[0].service_id).toBe(paintService.service_id);
    expect(await db1.prisma.configurationActivation.count({ where: { businessId: painting } })).toBe(3);
    const invalid = fixtureRows('painting', 'broken');
    invalid.Pricing![1]![7] = '=1+2';
    const failed = await config.stage(painting, 'operator-test', makeWorkbook(invalid), undefined, true);
    expect(failed.version).toBeNull();
    expect((await config.activeKnowledge(painting)).id).toBe(initialId);
    const protections = await db1.prisma.$queryRawUnsafe<{ relrowsecurity: boolean }[]>(
      "SELECT relrowsecurity FROM pg_class WHERE relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1) AND relname IN ('ImportBatch', 'ImportSource', 'ConfigurationVersion', 'ServiceProfile', 'KnowledgeEntry', 'ConfigurationActivation', 'KnowledgeGap', 'PricingContext', 'PricingContextService', 'Estimate', 'EstimateLine','AppointmentSlot','AppointmentAction','AppointmentVerification','AppointmentChange','AppointmentServiceItem','AppointmentSlotService')", schema,
    );
    expect(protections).toEqual(Array.from({ length: 17 }, () => ({ relrowsecurity: true })));
  }, 30000);

  it('can activate an approved client workbook in live mode and blocks a distinct fixture', async () => {
    const businessId = 'configuration-client';
    await tenant(businessId);
    await db1.prisma.business.update({ where: { id: businessId }, data: { isSampleData: false } });
    const service = new ConfigurationService(db1.prisma, new PostgresBookingLock(db1.lockPool, 2000), 'live');
    const rows = fixtureRows('bicycle', 'client-v1');
    rows['Business Info'] = rows['Business Info']!.filter(([key]) => key !== 'knowledge_version' && key !== 'direct_booking_enabled');
    rows.Services![1]![6] = '';
    rows.Appointments!.splice(1);
    const batch = await service.stage(businessId, 'operator-test', makeWorkbook(rows));
    expect(batch).toMatchObject({ classification: 'CLIENT', diagnostics: [] });
    const versionId = batch.version!.id;
    await service.approve(businessId, versionId, 'operator-test', 'Approver', 'approval-reference', batch.sources.map(source => source.sha256));
    expect(await service.activate(businessId, versionId, null, 'operator-test', 'PUBLISH')).toEqual({ activeVersionId: versionId, changed: true });
    rows['Business Info'] = rows['Business Info'].map(row => row[0] === 'configuration_version' ? [row[0], 'client-fixture'] : row);
    const fixture = await service.stage(businessId, 'operator-test', makeWorkbook(rows), undefined, true);
    expect(fixture.version).toBeTruthy();
    await expect(service.approve(businessId, fixture.version!.id, 'operator-test', 'Approver', 'approval-reference', fixture.sources.map(source => source.sha256)))
      .rejects.toMatchObject({ code: 'FIXTURE_CONFIGURATION' });
    expect((await service.activeKnowledge(businessId)).id).toBe(versionId);
  });

  appointmentWorkflowTests(() => [db1, db2], tenant, () => disposableDatabaseUrl);

  function pricingHarness() {
    let clock = now();
    const lock = new PostgresBookingLock(db1.lockPool, 2000);
    const fixtureEnv = { ...testEnv(), AREA_TOKEN_SECRET: 'test-area-secret-for-estimate-verification' };
    const fixtureDatabaseUrl = new URL(fixtureEnv.DATABASE_URL);
    fixtureDatabaseUrl.searchParams.set('schema', schema);
    fixtureEnv.DATABASE_URL = fixtureDatabaseUrl.toString();
    const config = new ConfigurationService(db1.prisma, lock, 'sandbox');
    const buildApp = (connection = db1, environment = fixtureEnv) => createApp({
      env: environment, store: createStore(connection.prisma), db: connection.prisma,
      lock: new PostgresBookingLock(connection.lockPool, 2000), calendar: new FakeCalendar(),
      logger: createLogger('silent'), now: () => clock,
    });
    const app = buildApp();
    const peer = buildApp(db2);
    const send = (businessId: string, name: string, args: object = {}, overrides: {
      callId?: string; key?: string; app?: typeof app; turns?: { role: string; content: string }[];
    } = {}) =>
      signedTool(overrides.app ?? app, name, args, { key: overrides.key ?? businessId,
        call: { call_id: overrides.callId ?? businessId, agent_id: 'agent-' + businessId, transcript_object: overrides.turns } });
    const stage = async (businessId: string, rows: ReturnType<typeof pricingRows>) => {
      const batch = await config.stage(businessId, 'operator-test', makeWorkbook(rows));
      expect(batch).toMatchObject({ classification: 'FIXTURE', diagnostics: [] });
      return batch;
    };
    const publish = async (businessId: string, batch: Awaited<ReturnType<typeof stage>>, previous: string | null = null) => {
      const versionId = batch.version!.id;
      await config.approve(businessId, versionId, 'operator-test', 'Fixture reviewer', 'test-evidence', batch.sources.map(source => source.sha256));
      await config.activate(businessId, versionId, previous, 'operator-test', 'PUBLISH');
      return versionId;
    };
    const setup = async (businessId: string, industry: 'painting' | 'bicycle', enabled = true, city?: string) => {
      await tenant(businessId);
      await db1.prisma.businessApiKey.create({ data: { businessId, label: 'Test tools', kind: 'tools', secretHash: secretHash(businessId) } });
      await send(businessId, 'get_business_information').expect(503);
      const rows = pricingRows(industry, 'v1');
      if (city) rows['Service Areas']![1]![3] = city;
      if (!enabled) rows['Business Info']!.find(([key]) => key === 'estimates_enabled')![1] = 'false';
      const batch = await stage(businessId, rows);
      await expect(config.activate(businessId, batch.version!.id, null, 'operator-test', 'PUBLISH'))
        .rejects.toMatchObject({ code: 'CONFIGURATION_NOT_APPROVED' });
      const versionId = await publish(businessId, batch);
      const startup = (await send(businessId, 'get_business_information').expect(200)).body;
      expect(startup.capabilities.estimates).toBe(enabled);
      return { versionId, startup };
    };
    const match = async (businessId: string, query: string) => {
      const { body } = await send(businessId, 'get_business_information', { service_query: query }).expect(200);
      expect(body.status).toBe('supported');
      return { service_query: query, service_ids: body.matches.map(({ service_id }: { service_id: string }) => service_id) as string[] };
    };
    return { config, fixtureEnv, buildApp, peer, stage, publish, setup, send, match };
  }

  const estimateLocation = { country: 'CA', region: 'ON', city: 'Example City' };
  const wallInput = { fields: [{ field_id: 'wall_area', value: '416', unit: 'sq_ft_wall' }] };
  const startupService = (startup: { services: { service_id: string; estimate_questions?: { field_id: string }[] }[] }, fieldId: string) => {
    const result = startup.services.find(service => service.estimate_questions?.some(field => field.field_id === fieldId));
    expect(result).toBeDefined();
    return result!;
  };

  it('upgrades populated Phase 3 bookings and estimates with the committed migrations', async () => {
    const h = pricingHarness(), id = 'upgrade-painting';
    await h.setup(id, 'painting');
    const result = await h.send(id, 'calculate_estimate', {
      service_query: 'walls', location: estimateLocation, estimate_request_id: 'upgrade', inputs: [wallInput],
    }).expect(200);
    expect(result.body.status).toBe('estimated');
    const appointment = await services().a.create(booking());
    await verifyAppointmentUpgrade(admin!, schema, ['demo-business', id], appointment.appointment_id, result.body.estimate_id);
  }, 30000);

  it('calculates in one call, handles missing units and reuses a normalized Canadian location', async () => {
    const h = pricingHarness(), id = 'estimate-direct';
    const { startup } = await h.setup(id, 'painting', true, 'Cambridge');
    const walls = startupService(startup, 'wall_area');
    expect(walls).toMatchObject({ estimate_location_fields: ['country', 'region', 'city'], estimate_questions: [
      { field_id: 'wall_area', label: 'Paintable wall area', input_type: 'number', question: 'What is the paintable wall area?',
        unit: 'sq_ft_wall', required: true, has_approved_default: false },
      { field_id: 'prep', input_type: 'enum', allowed_values: ['standard', 'extra'], required: false, has_approved_default: true },
    ] });
    const args = { service_ids: [walls.service_id], estimate_request_id: 'direct', location: { ...estimateLocation, city: 'Cambridge' },
      inputs: [{ fields: [{ field_id: walls.estimate_questions![0]!.field_id, value: '416', unit: 'ft²' }] }] };
    const result = await h.send(id, 'calculate_estimate', args).expect(200);
    expect(estimateResponse.parse(result.body)).toMatchObject({ status: 'estimated', total_low: '624.00', total_high: '1040.00',
      currency: 'CAD', tax_status: 'excluded', non_binding: true, requires_staff_review: true });
    expect(result.body).not.toHaveProperty('pricing_context_id');
    const saved = await db1.prisma.estimate.findUniqueOrThrow({ where: { id: result.body.estimate_id } });
    expect(saved.rawInputs).toMatchObject([{ fields: [{ field_id: 'wall_area', value: '416', unit: 'ft²' }] }]);
    expect(saved.resolvedInputs).toMatchObject([{ fields: [
      { field_id: 'wall_area', value: '416', unit: 'sq_ft_wall', origin: 'caller' }, { field_id: 'prep', value: 'standard', origin: 'approved_default' },
    ] }]);
    await h.send(id, 'calculate_estimate', { ...args, estimate_request_id: 'missing-unit', inputs: [{ fields: [{ field_id: 'wall_area', value: '416' }] }] }).expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ status: 'missing_information', fields: [{ issue: 'invalid_unit' }] }));
    await h.send(id, 'calculate_estimate', { ...args, location: { ...args.location, region: 'Ontario' } }).expect(200)
      .expect(({ body }) => expect(body).toEqual(result.body));
    await h.send(id, 'calculate_estimate', { ...args, location: { ...args.location, city: 'Outside' }, estimate_request_id: 'different' })
      .expect(200).expect(({ body }) => expect(body.status).toBe('unsupported_location'));
    await h.send(id, 'calculate_estimate', { ...args, service_ids: undefined, service_query: 'walls or cabinets', estimate_request_id: 'ambiguous' })
      .expect(200).expect(({ body }) => expect(body).toMatchObject({ status: 'clarify_service', candidates: expect.any(Array) }));
  });

  it('returns approved corrections for unknown fields and units and preserves valid inputs across retries', async () => {
    const h = pricingHarness(), id = 'estimate-input-corrections';
    const { startup } = await h.setup(id, 'painting');
    const cabinets = startupService(startup, 'door_count');
    const args = { service_ids: [cabinets.service_id], location: estimateLocation, estimate_request_id: 'corrected' };
    const door = { field_id: 'Cabinet doors', value: '2', unit: 'door' };
    const badDrawer = { field_id: 'drawer measurement?', value: '3', unit: 'box' };
    const unknown = (await h.send(id, 'calculate_estimate', { ...args, inputs: [{ fields: [door, badDrawer] }] }).expect(200)).body;
    expect(estimateResponse.parse(unknown)).toMatchObject({ status: 'missing_information', fields: expect.arrayContaining([
      expect.objectContaining({ issue: 'unknown_field', submitted_field_id: badDrawer.field_id, input_index: 0, field_index: 1 }),
      expect.objectContaining({ issue: 'missing', field_id: 'drawer_count' }),
    ]), approved_fields: [{ service_id: cabinets.service_id, fields: cabinets.estimate_questions }],
      accepted_inputs: [{ service_id: cabinets.service_id, fields: [{ ...door, field_id: 'door_count' }] }],
    });
    const correction = { ...badDrawer, field_id: 'drawer_count' };
    const badUnit = (await h.send(id, 'calculate_estimate', { ...args, inputs: [{ service_id: cabinets.service_id,
      fields: [...unknown.accepted_inputs[0].fields, correction] }] }).expect(200)).body;
    expect(estimateResponse.parse(badUnit)).toMatchObject({ status: 'missing_information', fields: [{ issue: 'invalid_unit',
      field_id: 'drawer_count', unit: 'drawer', submitted_unit: 'box', question: 'How many drawer fronts?' }], accepted_inputs: unknown.accepted_inputs });
    expect(await db1.prisma.estimate.count()).toBe(0);
    expect(await db1.prisma.pricingContext.count()).toBe(0);
    await h.send(id, 'calculate_estimate', { ...args, inputs: [{ service_id: cabinets.service_id,
      fields: [...badUnit.accepted_inputs[0].fields, { ...correction, unit: 'drawer' }] }] }).expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ status: 'estimated', total_low: '350.00', total_high: '620.00' }));
  });

  it('reports field conflicts and missing locations without dropping another valid answer', async () => {
    const h = pricingHarness(), id = 'estimate-location-corrections';
    const { startup } = await h.setup(id, 'painting');
    const cabinets = startupService(startup, 'door_count');
    const drawer = { field_id: 'drawer_count', value: '3', unit: 'drawer' };
    const door = { field_id: 'door_count', value: '2', unit: 'door' };
    const args = { service_ids: [cabinets.service_id], estimate_request_id: 'location' };
    await h.send(id, 'calculate_estimate', { ...args, inputs: [{ fields: [door, drawer] }] }).expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ status: 'missing_location', missing_fields: ['country'], fields: [],
        accepted_inputs: [{ service_id: cabinets.service_id, fields: [door, drawer] }],
      }));
    const inputs = [{ fields: [door, drawer, { ...door, field_id: 'Cabinet doors', value: '4' }] }];
    const noCountry = (await h.send(id, 'calculate_estimate', { ...args, inputs, location: { region: 'ON' } }).expect(200)).body;
    expect(estimateResponse.parse(noCountry)).toMatchObject({ status: 'missing_location', missing_fields: ['country'],
      fields: [{ issue: 'duplicate_field', field_id: 'door_count' }],
      accepted_inputs: [{ service_id: cabinets.service_id, fields: [drawer] }],
    });
    const noCity = (await h.send(id, 'calculate_estimate', { ...args, location: { country: 'CA', region: 'ON' },
      inputs: [{ fields: [...noCountry.accepted_inputs[0].fields, door, { ...door, field_id: 'Cabinet doors' }] }],
    }).expect(200)).body;
    expect(estimateResponse.parse(noCity)).toMatchObject({ status: 'missing_location', missing_fields: ['city'], fields: [],
      accepted_inputs: [{ service_id: cabinets.service_id, fields: [door, drawer] }],
    });
    expect(await db1.prisma.estimate.count()).toBe(0);
    await h.send(id, 'calculate_estimate', { ...args, location: estimateLocation, inputs: noCity.accepted_inputs }).expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ status: 'estimated', total_low: '350.00', total_high: '620.00' }));
  });

  it('prices whole projects, records provenance and deduplicates identical concurrent calculations', async () => {
    const h = pricingHarness(), id = 'estimate-project';
    const { versionId } = await h.setup(id, 'painting');
    const walls = (await h.match(id, 'walls')).service_ids[0]!;
    const cabinets = (await h.match(id, 'cupboards')).service_ids[0]!;
    const args = { service_ids: [walls, cabinets], location: estimateLocation, estimate_request_id: 'project',
      inputs: [{ service_id: walls, ...wallInput }, { service_id: cabinets, fields: [
        { field_id: 'door_count', value: '2', unit: 'door' }, { field_id: 'drawer_count', value: '3', unit: 'drawer' },
      ] }] };
    await h.send(id, 'calculate_estimate', { ...args, inputs: [wallInput, { ...args.inputs[1], service_id: 'unselected' }] }).expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ status: 'missing_information', fields: expect.arrayContaining([
        expect.objectContaining({ issue: 'service_required', input_index: 0 }),
        expect.objectContaining({ issue: 'invalid_service', service_id: 'unselected', input_index: 1 }),
      ]), accepted_inputs: [] }));
    const [first, second] = await Promise.all([
      h.send(id, 'calculate_estimate', args).expect(200),
      h.send(id, 'calculate_estimate', { ...args, service_ids: [...args.service_ids].reverse(), inputs: [...args.inputs].reverse() }, { app: h.peer }).expect(200),
    ]);
    expect(second.body).toEqual(first.body);
    expect(first.body).toMatchObject({ status: 'estimated', total_low: '974.00', total_high: '1660.00',
      assumptions: expect.arrayContaining([expect.objectContaining({ field_id: 'prep', value: 'standard' })]) });
    expect(await db1.prisma.estimate.count()).toBe(1);
    const saved = await db1.prisma.estimate.findUniqueOrThrow({ where: { id: first.body.estimate_id }, include: { lines: true } });
    expect(saved).toMatchObject({ versionId, sources: {
      workbook_sha256: expect.any(String), rows: expect.arrayContaining([expect.objectContaining({ sheet: 'Service Areas', row: 2 })]),
    } });
    expect(saved.lines).toHaveLength(3);
    await h.send(id, 'calculate_estimate', { ...args, inputs: [] }).expect(409);
    await h.send(id, 'calculate_estimate', { ...args, rate: '1' }).expect(400);
  });

  it('isolates estimates by tenant and call and honors disabled pricing and manual quotes', async () => {
    const h = pricingHarness(), bike = 'estimate-bike', paint = 'estimate-paint', disabled = 'estimate-off';
    await h.setup(bike, 'bicycle'); await h.setup(paint, 'painting'); await h.setup(disabled, 'bicycle', false);
    const walls = (await h.match(paint, 'walls')).service_ids;
    const args = { service_query: 'bike tune-up', estimate_request_id: 'quote',
      inputs: [{ fields: [{ field_id: 'quantity', value: '1.5', unit: 'hour' }] }] };
    await h.send(disabled, 'calculate_estimate', args).expect(200).expect(({ body }) => expect(body.status).toBe('estimates_disabled'));
    await h.send(bike, 'calculate_estimate', { service_query: 'cracked frame', estimate_request_id: 'staff' }).expect(200)
      .expect(({ body }) => expect(body.status).toBe('manual_quote_required'));
    await h.send(bike, 'calculate_estimate', { estimate_request_id: 'foreign', service_ids: walls }).expect(404);
    await h.send(bike, 'calculate_estimate', args, { key: paint }).expect(401);
    await h.send(bike, 'calculate_estimate', args, { callId: 'another' }).expect(409);
    const first = await h.send(bike, 'calculate_estimate', args).expect(200);
    expect(first.body).toMatchObject({ status: 'estimated', total_low: '7650', total_high: '9150', currency: 'JPY', tax_status: 'included' });
    await h.send(bike, 'get_business_information', {}, { callId: 'another' }).expect(200);
    const second = await h.send(bike, 'calculate_estimate', args, { callId: 'another' }).expect(200);
    expect(second.body.estimate_id).not.toBe(first.body.estimate_id);
    expect(await db1.prisma.estimate.findUnique({ where: { id_businessId: { id: first.body.estimate_id, businessId: paint } } })).toBeNull();
    await h.send(bike, 'calculate_estimate', args, { app: h.buildApp(db1, { ...h.fixtureEnv, CONFIGURATION_ENVIRONMENT: 'live' }) }).expect(503);
  });

  it('rolls back failed estimate writes and preserves published estimate history', async () => {
    const h = pricingHarness(), id = 'estimate-publication';
    const { versionId: original } = await h.setup(id, 'painting');
    const args = { service_query: 'walls', location: estimateLocation, estimate_request_id: 'historical', inputs: [wallInput] };
    const table = '"' + schema + '"."EstimateLine"';
    await admin!.query('ALTER TABLE ' + table + ' ADD CONSTRAINT "test_fail_price_write" CHECK ("rateId" <> \'R001\') NOT VALID');
    try {
      await h.send(id, 'calculate_estimate', args).expect(500);
      expect(await db1.prisma.estimate.count()).toBe(0);
      expect(await db1.prisma.pricingContext.count()).toBe(0);
    } finally {
      await admin!.query('ALTER TABLE ' + table + ' DROP CONSTRAINT "test_fail_price_write"');
    }
    const saved = await h.send(id, 'calculate_estimate', args).expect(200);
    const update = await h.stage(id, pricingRows('painting', 'v2', '2.00'));
    await h.publish(id, update, original);
    await h.send(id, 'calculate_estimate', args).expect(409);
    await h.send(id, 'get_business_information').expect(200);
    await h.send(id, 'calculate_estimate', { ...args, estimate_request_id: 'revised' }).expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ total_low: '832.00', publication_revision: 2 }));
    const persisted = await db2.prisma.estimate.findUniqueOrThrow({ where: { id: saved.body.estimate_id } });
    expect(persisted).toMatchObject({ versionId: original, publicationRevision: 1 });
    expect(persisted.totalLow.toString()).toBe('624');
  });

  it('upgrades populated legacy tables without changing bookings and rejects duplicate calendar assignments', async () => {
    const legacySchema = 'mira_legacy_' + randomUUID().replaceAll('-', ''), client = await admin!.connect();
    try {
      await client.query(`CREATE SCHEMA "${legacySchema}"`); await client.query(`SET search_path TO "${legacySchema}"`);
      for (const migration of ['202610110001_initial', '202610110002_constraints', '202611260001_sms_notifications']) await client.query(await readFile(resolve('prisma/migrations', migration, 'migration.sql'), 'utf8'));
      await client.query(`INSERT INTO "Business" ("id","name","phoneNumber","address","timezone","operatingHours","policies","calendarId","updatedAt") VALUES ('legacy','Legacy','+15195550100','address','America/Toronto','{}','{}','original-calendar',NOW()), ('duplicate','Duplicate','+15195550101','address','America/Toronto','{}','{}','original-calendar',NOW())`);
      const migration = await readFile(resolve('prisma/migrations/202612030001_multi_tenant/migration.sql'), 'utf8');
      await expect(client.query(migration)).rejects.toThrow('Duplicate calendar assignments');
      await client.query('ROLLBACK');
      await client.query(`DELETE FROM "Business" WHERE id = 'duplicate'`);
      await client.query(`INSERT INTO "Service" ("id","businessId","name","description","durationMinutes") VALUES ('service','legacy','Repair','Repair',60)`);
      await client.query(`INSERT INTO "Customer" ("id","businessId","name","phoneNumber","updatedAt") VALUES ('customer','legacy','Caller','+15195550123',NOW())`);
      await client.query(`INSERT INTO "BookingAttempt" ("bookingRequestId","businessId","customerId","serviceId","calendarId","eventId","fingerprint","snapshot","startTime","endTime","reservedStart","reservedEnd","state","updatedAt") VALUES ('request','legacy','customer','service','original-calendar','original-event','fingerprint','{}','2027-01-01 09:00Z','2027-01-01 10:00Z','2027-01-01 09:00Z','2027-01-01 10:15Z','CONFIRMED',NOW())`);
      await client.query(`INSERT INTO "Appointment" ("id","businessId","customerId","serviceId","startTime","endTime","serviceAddress","problemDescription","googleCalendarEventId","bookingRequestId","updatedAt") VALUES ('appointment','legacy','customer','service','2027-01-01 09:00Z','2027-01-01 10:00Z','address','repair','original-event','request',NOW())`);
      await client.query(`INSERT INTO "CallLog" ("id","businessId","retellCallId","callStatus") VALUES ('call','legacy','retell-call','ended')`);
      await client.query(`INSERT INTO "WebhookReceipt" ("id","event","retellCallId") VALUES ('receipt','call_ended','retell-call')`);
      await client.query(migration);
      for (const phase of ['202612040001_configuration', '202612040002_verified_knowledge', '202612050001_pricing']) {
        await client.query(await readFile(resolve('prisma/migrations', phase, 'migration.sql'), 'utf8'));
      }
      expect((await client.query(`SELECT "googleCalendarEventId","bookingRequestId" FROM "Appointment"`)).rows).toEqual([{ googleCalendarEventId: 'original-event', bookingRequestId: 'request' }]);
      expect((await client.query(`SELECT "selectedCalendarId","status","encryptedToken" FROM "GoogleCalendarConnection"`)).rows).toEqual([{ selectedCalendarId: 'original-calendar', status: 'DISCONNECTED', encryptedToken: null }]);
      expect((await client.query(`SELECT "businessId" FROM "WebhookReceipt"`)).rows[0].businessId).toBe('legacy');
    } finally { await client.query('SET search_path TO public'); await client.query(`DROP SCHEMA IF EXISTS "${legacySchema}" CASCADE`); client.release(); }
  });
});
