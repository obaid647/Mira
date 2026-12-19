import { parseEnv } from './config/env.js';
import { createDatabase } from './config/database.js';
import { createStore } from './config/store.js';
import { createLogger } from './utils/logger.js';
import { createApp } from './app.js';
import { DatabaseCalendarCredentials } from './integrations/google-calendar/credentials.js';
import { GoogleCalendar } from './integrations/google-calendar/calendar.service.js';
import { PostgresBookingLock } from './modules/appointments/booking-lock.js';
import { ZodError } from 'zod';
import { NotificationRepository } from './modules/notifications/notification.repository.js';
import { SmsDispatcher } from './modules/notifications/notification.service.js';
import { TwilioSmsSender } from './integrations/twilio/sms.service.js';
try {
  const env = parseEnv(process.env), logger = createLogger(env.LOG_LEVEL);
  const db = createDatabase(env);
  const lock = new PostgresBookingLock(db.lockPool, env.BOOKING_LOCK_WAIT_MS);
  const store = createStore(db.prisma);
  const twilioSms = env.SMS_ENABLED ? new TwilioSmsSender(env) : undefined;
  const notifications = twilioSms ? new SmsDispatcher(new NotificationRepository(db.prisma, {
    lock, store, sender: env.TWILIO_PHONE_NUMBER!, fixturesAllowed: env.CONFIGURATION_ENVIRONMENT === 'sandbox',
  }), twilioSms, logger) : undefined;
  db.lockPool.on('error', () => logger.error({ code: 'DATABASE_UNAVAILABLE' }, 'Idle booking connection failed'));
  const app = createApp({ env, logger, notifications, twilioSms, db: db.prisma, store, calendar: new GoogleCalendar(new DatabaseCalendarCredentials(env, db.prisma), env.CALENDAR_TIMEOUT_MS), lock });
  const server = app.listen(env.PORT, '0.0.0.0', () => {
    logger.info({ port: env.PORT }, 'Mira backend listening');
    notifications?.start();
    if (!env.RETELL_API_KEY) logger.warn('Retell signatures are unconfigured');
    if (!env.GOOGLE_CLIENT_ID) logger.warn('Google Calendar is unconfigured; availability and booking will return errors');
  });
  server.requestTimeout = 30000;
  server.on('error', async () => { logger.fatal({ code: 'SERVER_START_FAILED' }, 'Server could not start'); await notifications?.stop(); await db.close(); process.exitCode = 1; });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    const notificationsStopped = notifications?.stop();
    const timer = setTimeout(() => { logger.error('Graceful shutdown timed out'); process.exit(1); }, 25000);
    timer.unref();
    server.close(async () => { await notificationsStopped; await db.close(); clearTimeout(timer); process.exitCode = 0; });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} catch (error) {
  // Startup diagnostics list variable names only, never their values.
  const fields = error instanceof ZodError ? error.issues.map(issue => issue.path.join('.')) : [];
  createLogger().fatal({ fields }, 'Startup configuration failed. Check .env.');
  process.exitCode = 1;
}
