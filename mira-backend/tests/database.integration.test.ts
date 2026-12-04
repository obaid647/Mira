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
import { createLead } from '../src/modules/leads/lead.service.js';
import { retellBookingPrefix } from '../src/utils/identity.js';
import { NotificationRepository } from '../src/modules/notifications/notification.repository.js';
import { SmsDispatcher } from '../src/modules/notifications/notification.service.js';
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

describe('Real PostgreSQL migrations and concurrency', () => {
  let embedded: EmbeddedPostgres | undefined, admin: Pool | undefined;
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
      embedded = new EmbeddedPostgres({ databaseDir: dir, user: 'postgres', password: randomUUID(), port, persistent: false, onLog: () => {}, onError: () => {} });
      await embedded.initialise(); await embedded.start();
      const client = embedded.getPgClient('postgres', '127.0.0.1');
      // getPgClient owns the generated password; do not output it.
      const cfg = (client as unknown as { connectionParameters: { user: string; password: string; port: number } }).connectionParameters;
      url = `postgresql://${cfg.user}:${encodeURIComponent(cfg.password)}@127.0.0.1:${cfg.port}/postgres`;
    }
    const ssl = process.env.TEST_DATABASE_URL ? process.env.DATABASE_SSL !== 'false' : false;
    const target = new URL(url); target.searchParams.set('schema', schema);
    const env = { ...testEnv(), DATABASE_URL: target.toString(), DATABASE_SSL: ssl, DATABASE_CA_BASE64: process.env.DATABASE_CA_BASE64 };
    admin = new Pool(connectionOptions(env)); await admin.query(`CREATE SCHEMA "${schema}"`);
    // Exercise the actual committed Prisma migrations, not a mock or db push.
    await promisify(execFile)(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], { env: { ...process.env, DIRECT_URL: target.toString(), DATABASE_URL: target.toString() }, timeout: 60000, windowsHide: true });
    db1 = createDatabase(env); db2 = createDatabase(env);
    const b = demoBusiness('demo-business', 'integration-calendar', 'agent-demo');
    await db1.prisma.business.create({ data: { ...b, operatingHours: b.operatingHours as unknown as Prisma.InputJsonObject } });
    await db1.prisma.googleCalendarConnection.create({ data: { businessId: b.id, googleSubject: 'integration-subject', selectedCalendarId: 'integration-calendar', status: 'CONNECTED', scopes: [] } });
    await db1.prisma.service.createMany({ data: demoServices() });
  }, 90000);
  beforeEach(async () => {
    await db1.prisma.$transaction([db1.prisma.smsNotification.deleteMany(), db1.prisma.callLog.deleteMany(), db1.prisma.webhookReceipt.deleteMany(), db1.prisma.lead.deleteMany(), db1.prisma.appointment.deleteMany(), db1.prisma.bookingAttempt.deleteMany(), db1.prisma.customer.deleteMany()]);
    await db1.prisma.googleOAuthState.deleteMany(); await db1.prisma.businessApiKey.deleteMany(); await db1.prisma.businessPhoneNumber.deleteMany();
    await db1.prisma.googleCalendarConnection.deleteMany({ where: { businessId: { not: 'demo-business' } } });
  });
  afterAll(async () => {
    if (db1) await db1.close(); if (db2) await db2.close();
    if (admin) { try { await admin.query(`DROP SCHEMA "${schema}" CASCADE`); } finally { await admin.end(); } }
    if (embedded) await embedded.stop();
  }, 30000);
  function services(smsEnabled = false) {
    const calendar = new FakeCalendar();
    const store1 = createStore(db1.prisma), store2 = createStore(db2.prisma);
    const notifications = { enabled: smsEnabled, wake() {} };
    return { calendar, store1, store2, a: new AppointmentService(store1, calendar, new PostgresBookingLock(db1.lockPool, 2000), now, notifications), b: new AppointmentService(store2, calendar, new PostgresBookingLock(db2.lockPool, 2000), now, notifications) };
  }
  it('creates one notification atomically with a consented booking across repeated and concurrent requests', async () => {
    const { a, b } = services(true);
    const input = booking({ sms_consent: true });
    const [first, second] = await Promise.all([a.create(input), b.create(input)]);
    expect(first.appointment_id).toBe(second.appointment_id);
    expect(await db1.prisma.smsNotification.count()).toBe(1);
    const notification = await db1.prisma.smsNotification.findFirstOrThrow();
    await expect(db1.prisma.smsNotification.create({ data: { appointmentId: notification.appointmentId, businessId: notification.businessId, eventKey: notification.eventKey, recipient: notification.recipient, body: notification.body } })).rejects.toThrow();
    expect(notification.state).toBe('PENDING');
  });
  it('requires consent, queues only when enabled, and does not backfill historical bookings', async () => {
    const { a } = services(); await a.create(booking({ sms_consent: true }));
    const enabled = services(true); await enabled.a.create(booking({ sms_consent: true }));
    await enabled.a.create(booking({ booking_request_id: 'no-consent', appointment_start: '2026-10-12T11:00:00-04:00' }));
    expect(await db1.prisma.smsNotification.count()).toBe(0);
  });
  it('waits for durable end evidence, tolerates event ordering, and claims once across connections', async () => {
    const { a, store1 } = services(true), context = { callId: 'call-sms-db', agentId: 'agent-demo' };
    await a.create({ ...callBooking({ sms_consent: true }), business_id: 'demo-business' }, context);
    const repo1 = new NotificationRepository(db1.prisma), repo2 = new NotificationRepository(db2.prisma);
    expect(await repo1.claimNext()).toBeNull();
    await store1.recordWebhook({ event: 'call_analyzed', businessId: 'demo-business', callId: context.callId, rank: 3, status: 'ended' });
    await store1.recordWebhook({ event: 'call_started', businessId: 'demo-business', callId: context.callId, rank: 1, status: 'ongoing' });
    const claimed = (await Promise.all([repo1.claimNext(), repo2.claimNext()])).filter(n => n !== null);
    expect(claimed).toHaveLength(1);
    // A crashed process leaves its claim durable, even before a Twilio response is recorded.
    expect(await new NotificationRepository(db2.prisma).claimNext()).toBeNull();
    await repo1.complete(claimed[0]!.id, { state: 'ACCEPTED', twilioSid: 'SM-db' });
    expect((await db2.prisma.smsNotification.findFirstOrThrow()).twilioSid).toBe('SM-db');
  });
  it('sends once with competing dispatchers and handles end evidence arriving before confirmation', async () => {
    const { a, store1 } = services(true), context = { callId: 'call-early-db', agentId: 'agent-demo' };
    await store1.recordWebhook({ event: 'call_ended', businessId: 'demo-business', callId: context.callId, rank: 2, status: 'ended' });
    await a.create({ ...callBooking({ sms_consent: true }), business_id: 'demo-business' }, context);
    const sender = { sendSms: vi.fn().mockResolvedValue({ sid: 'SM-once' }) }, logger = createLogger('silent');
    const d1 = new SmsDispatcher(new NotificationRepository(db1.prisma), sender, logger), d2 = new SmsDispatcher(new NotificationRepository(db2.prisma), sender, logger);
    await Promise.all([d1.run(), d2.run()]); expect(sender.sendSms).toHaveBeenCalledTimes(1);
    await Promise.all([d1.run(), d2.run()]); expect(sender.sendSms).toHaveBeenCalledTimes(1);
  });
  it('queues a recovered booking once after an uncertain calendar insertion', async () => {
    const { a, b, store1 } = services(true);
    vi.spyOn(store1, 'confirm').mockRejectedValueOnce(new Error('injected save failure'));
    await expect(a.create(booking({ sms_consent: true }))).rejects.toMatchObject({ code: 'BOOKING_RECONCILIATION_REQUIRED' });
    expect(await db1.prisma.smsNotification.count()).toBe(0);
    const attempt = (await store1.unresolved('demo-business'))[0]!;
    await b.reconcile(attempt); await b.reconcile(attempt);
    expect(await db1.prisma.smsNotification.count()).toBe(1);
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
  it('deduplicates urgent leads concurrently', async () => { const { store1, store2 } = services(); const input = { business_id: 'demo-business', service_requested: 'pipe leak', notes: 'urgent callback', urgency: 'urgent' as const, lead_request_id: 'lead:one' }; const [first, second] = await Promise.all([createLead(store1, input), createLead(store2, input)]); expect(first.lead_id).toBe(second.lead_id); expect(await db1.prisma.lead.count()).toBe(1); });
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
  it('deduplicates equal booking and lead IDs within each tenant without coupling independent calendars', async () => {
    await tenant('tenant-a'); await tenant('tenant-b');
    for (const id of ['tenant-a', 'tenant-b']) await db1.prisma.googleCalendarConnection.update({ where: { businessId: id }, data: { googleSubject: id, selectedCalendarId: 'calendar-' + id, status: 'CONNECTED' } });
    const { a, b, calendar } = services();
    const inputs = ['tenant-a', 'tenant-b'].map(id => booking({ business_id: id, service_id: id + ':pipe-repair' }));
    const first = await Promise.all([a.create(inputs[0]!), b.create(inputs[1]!)]);
    expect(first[0]!.appointment_id).not.toBe(first[1]!.appointment_id); expect(calendar.inserts).toBe(2);
    expect((await a.create(inputs[0]!)).appointment_id).toBe(first[0]!.appointment_id);
    expect((await b.create(inputs[1]!)).appointment_id).toBe(first[1]!.appointment_id);
    expect(await db1.prisma.customer.count()).toBe(2);
    const leads = inputs.map(input => ({ business_id: input.business_id, lead_request_id: 'same-lead-id', service_requested: 'repair', notes: 'callback', urgency: 'routine' as const }));
    const stored = await Promise.all(leads.map(input => createLead(createStore(db1.prisma), input)));
    expect(stored[0]!.lead_id).not.toBe(stored[1]!.lead_id);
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
  it('publishes two unrelated businesses, isolates sources, and restores a prior snapshot', async () => {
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
      const workbook = makeWorkbook(fixtureRows(industry, label, revised));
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
    const app = createApp({ env: testEnv(), store: createStore(db1.prisma), db: db1.prisma, lock: lock1, calendar: new FakeCalendar(), logger: createLogger('silent'), now });
    const send = (businessId: string, name: string, args: object = {}) => signedTool(app, name, args, {
      key: businessId, call: { agent_id: businessId, call_id: businessId, call_type: 'phone_call', direction: 'inbound',
        to_number: businessId === painting ? '+15195550190' : '+15195550191' },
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
    expect(paintingInfo.body).toMatchObject({ timezone: 'America/Toronto', capabilities: { direct_booking: false, lead_capture: true, estimates: false } });
    expect(bikeInfo.body).toMatchObject({ timezone: 'America/Vancouver', capabilities: { direct_booking: true, lead_capture: false, estimates: false } });
    const paintService = (await send(painting, 'get_services', { service_query: 'paint walls' }).expect(200)).body.service;
    const bikeService = (await send(bicycle, 'get_services', { service_query: 'bike tune-up' }).expect(200)).body.service;
    expect(paintService).toMatchObject({ duration_minutes: null });
    expect(bikeService).toMatchObject({ duration_minutes: 30 });
    expect(paintService.id).not.toBe(bikeService.id);
    expect(bikeService).not.toHaveProperty('price');
    expect((await config.search(painting, 'FAQ01')).entries[0]?.answer).toBe('Clear the walls.');
    expect((await config.search(bicycle, 'walls')).entries).toEqual([]);
    expect((await config.search(painting, 'FAQ02')).entries).toEqual([]);
    expect((await config.search(painting, 'FAQ02', 'S001')).entries).toHaveLength(1);
    const operator = '/api/operator/businesses/' + painting;
    await request(app).patch(operator).set('x-operator-key', testEnv().OPERATOR_API_KEY).send({ name: 'Unapproved edit' }).expect(409);
    await request(app).post(operator + '/services').set('x-operator-key', testEnv().OPERATOR_API_KEY)
      .send({ name: 'Unapproved', description: 'Unapproved edit', aliases: [], durationMinutes: 30 }).expect(409);
    await request(app).get(operator).set('x-api-key', bicycle).expect(401);
    await expect(db1.prisma.business.update({ where: { id: bicycle }, data: { activeConfigurationId: initialId } })).rejects.toThrow();
    await send(painting, 'check_availability', { service_id: paintService.id, date: '2026-10-12' }).expect(409);
    await send(bicycle, 'check_availability', { service_id: paintService.id, date: '2026-10-12' }).expect(404);
    await send(bicycle, 'create_lead', { service_requested: 'tune-up', notes: 'Please call', lead_request_id: 'test-lead' }).expect(409);

    const available = await send(bicycle, 'check_availability', { service_id: bikeService.id, date: '2026-10-12' }).expect(200);
    const booked = await send(bicycle, 'create_appointment', callBooking({
      service_id: bikeService.id, appointment_start: available.body.available_slots[0].start,
    })).expect(200);
    expect(await db1.prisma.appointment.findUnique({ where: { id: booked.body.appointment_id } })).toMatchObject({ businessId: bicycle, serviceId: bikeService.id });
    await db1.prisma.bookingAttempt.update({ where: { businessId_bookingRequestId: { businessId: bicycle, bookingRequestId: booked.body.booking_request_id } }, data: { state: 'INSERTING' } });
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
    await send(painting, 'get_services', { service_query: 'paint walls' }).expect(409);
    expect((await send(painting, 'get_business_information').expect(200)).body.configuration_version_id).toBe(active);
    await config.activate(painting, initialId, active, 'operator-test', 'ROLLBACK');
    await send(painting, 'get_services', { service_query: 'paint walls' }).expect(409);
    expect((await send(painting, 'get_business_information').expect(200)).body.name).toBe('Example Painting');
    expect((await config.search(painting, 'FAQ01')).entries[0]?.answer).toBe('Clear the walls.');
    expect((await send(painting, 'get_services', { service_query: 'paint walls' }).expect(200)).body.service.id).toBe(paintService.id);
    expect(await db1.prisma.configurationActivation.count({ where: { businessId: painting } })).toBe(3);
    const invalid = fixtureRows('painting', 'broken');
    invalid.Pricing![1]![7] = '=1+2';
    const failed = await config.stage(painting, 'operator-test', makeWorkbook(invalid), undefined, true);
    expect(failed.version).toBeNull();
    expect((await config.activeKnowledge(painting)).id).toBe(initialId);
    const protections = await db1.prisma.$queryRawUnsafe<{ relrowsecurity: boolean }[]>(
      "SELECT relrowsecurity FROM pg_class WHERE relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1) AND relname IN ('ImportBatch', 'ImportSource', 'ConfigurationVersion', 'ServiceProfile', 'KnowledgeEntry', 'ConfigurationActivation')", schema,
    );
    expect(protections).toEqual(Array.from({ length: 6 }, () => ({ relrowsecurity: true })));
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
      expect((await client.query(`SELECT "googleCalendarEventId","bookingRequestId" FROM "Appointment"`)).rows).toEqual([{ googleCalendarEventId: 'original-event', bookingRequestId: 'request' }]);
      expect((await client.query(`SELECT "selectedCalendarId","status","encryptedToken" FROM "GoogleCalendarConnection"`)).rows).toEqual([{ selectedCalendarId: 'original-calendar', status: 'DISCONNECTED', encryptedToken: null }]);
      expect((await client.query(`SELECT "businessId" FROM "WebhookReceipt"`)).rows[0].businessId).toBe('legacy');
    } finally { await client.query('SET search_path TO public'); await client.query(`DROP SCHEMA IF EXISTS "${legacySchema}" CASCADE`); client.release(); }
  });
});
