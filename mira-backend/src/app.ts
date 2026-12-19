import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { Env } from './config/env.js';
import type { BookingLock, Store } from './types/domain.js';
import type { Calendar } from './integrations/google-calendar/calendar.types.js';
import { AppointmentVerification, appointmentVerificationPath } from './modules/appointments/verification.js';
import { appointmentVerificationRoutes } from './modules/appointments/verification.routes.js';
import { TwilioSmsSender, type SmsSender } from './integrations/twilio/sms.service.js';
import { AppointmentService } from './modules/appointments/appointment.service.js';
import { retellRoutes } from './integrations/retell/retell.routes.js';
import { verifySignature, type RawRequest } from './integrations/retell/retell.adapter.js';
import { handleWebhook } from './modules/calls/call.webhook.js';
import { errorHandler } from './middleware/errors.js';
import { AppError } from './utils/errors.js';
import { docsRoutes } from './docs/docs.routes.js';
import type { BookingNotifications } from './modules/notifications/notification.service.js';
import type { PrismaClient } from './generated/prisma/client.js';
import { operatorRoutes } from './modules/businesses/operator.routes.js';
import { GoogleConnectionService } from './integrations/google-calendar/oauth.service.js';
import { OfficialGoogleOAuth, type GoogleOAuthProvider } from './integrations/google-calendar/oauth.provider.js';
import { googleConnectionRoutes, googleCallbackQuery } from './integrations/google-calendar/oauth.routes.js';
import { PricingRepository } from './modules/pricing/pricing.repository.js';
import { PricingService } from './modules/pricing/pricing.service.js';
import { NotificationRepository, optedOut, recipientResource } from './modules/notifications/notification.repository.js';
import { latestConsent } from './modules/notifications/appointment-notifications.js';
import { twilioSmsRoutes } from './integrations/twilio/sms.routes.js';
import { followUpOperatorRoutes } from './modules/leads/followup.operator.js';
export interface AppDependencies { env: Env; store: Store; calendar: Calendar; lock: BookingLock; logger: Logger; now?: () => Date; notifications?: BookingNotifications; db?: PrismaClient; googleOAuth?: GoogleOAuthProvider; twilioSms?: SmsSender }
export function createApp({ env, store, calendar, lock, logger, now = () => new Date(), notifications, db, googleOAuth, twilioSms }: AppDependencies) {
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const requestId = randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('x-request-id', requestId);
    const started = performance.now();
    res.on('finish', () => logger.info({ requestId, method: req.method, path: req.route?.path ?? 'unmatched', status: res.statusCode, durationMs: Math.round(performance.now() - started) }, 'Request completed'));
    next();
  });
  app.use(helmet());
  const bookingNotifications = env.SMS_ENABLED ? notifications : undefined;
  const pricing = db ? new PricingService(store, new PricingRepository(db, env.DATABASE_URL), lock, now, env.AREA_TOKEN_SECRET) : undefined;
  const sender = env.TWILIO_PHONE_NUMBER;
  const twilio = twilioSms ?? (sender && env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN ? new TwilioSmsSender(env) : undefined);
  const notificationData = db && sender ? new NotificationRepository(db, {
    lock, store, sender, fixturesAllowed: env.CONFIGURATION_ENVIRONMENT === 'sandbox', now,
  }) : undefined;
  const verification = db ? new AppointmentVerification(db, now,
    env.SMS_ENABLED && env.RETELL_API_KEY && env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN
      && sender && twilio && notificationData && env.APPOINTMENT_VERIFICATION_ORIGIN && env.APPOINTMENT_OTP_SECRET ? {
      secret: env.APPOINTMENT_OTP_SECRET,
      origin: env.APPOINTMENT_VERIFICATION_ORIGIN,
      reportFailure: () => logger.warn({ code: 'VERIFICATION_SMS_FAILED' }, 'Appointment verification submission failed'),
      send: (businessId, recipient, consentAt, body) => lock.withLock(recipientResource(sender, recipient), async assertHeld => {
        const [suppression, withdrawal] = await Promise.all([
          db.smsSenderSuppression.findUnique({ where: { sender_recipient: { sender, recipient } } }),
          latestConsent(db, businessId, recipient, 'all'),
        ]);
        if (suppression?.blocked || (suppression && consentAt <= suppression.consentAfter) || withdrawal) return false;
        assertHeld();
        try {
          const result = await twilio.sendSms({ to: recipient, body });
          if (!optedOut(result.errorCode ? 'TWILIO_' + result.errorCode : undefined)) {
            return ['queued', 'accepted', 'sending', 'sent', 'delivered'].includes(result.status ?? '');
          }
        } catch (error) {
          if (!optedOut('TWILIO_' + (error as { code?: unknown } | null)?.code)) throw error;
        }
        await notificationData.suppressSender(sender, recipient, now(), null);
        return false;
      }),
    } : undefined) : undefined;
  if (verification?.available) app.use(appointmentVerificationPath, appointmentVerificationRoutes(verification));
  app.use(cors({ origin: env.CORS_ORIGINS, credentials: false }));
  app.use(express.json({ limit: '1mb', verify: (req, _res, buffer) => { (req as RawRequest).rawBody = Buffer.from(buffer); } }));
  app.get('/health', (_req, res) => res.json({ success: true, status: 'ok' }));
  app.get('/ready', async (_req, res) => {
    try { await store.ping(); } catch { throw new AppError('DATABASE_UNAVAILABLE', 'The database is unavailable.', 503); }
    res.json({ success: true, status: 'ready' });
  });
  app.use('/api/retell', retellRoutes(env, store, calendar,
    new AppointmentService(store, calendar, lock, now, bookingNotifications), lock, now, logger, pricing, db, verification));
  app.post('/api/webhooks/retell', async (req, res) => {
    await verifySignature(req, env);
    await handleWebhook(store, req.body, env);
    try { bookingNotifications?.wake(); }
    catch { logger.error({ code: 'SMS_WAKE_FAILED' }, 'SMS dispatcher wake failed; pending notifications remain queued'); }
    res.status(204).end();
  });
  if (notificationData) app.use('/api/webhooks/twilio', twilioSmsRoutes(env, notificationData, lock, twilio, now));
  if (db) {
    const connections = new GoogleConnectionService(db, lock, googleOAuth ?? new OfficialGoogleOAuth(env), env, now);
    app.use('/api/operator/businesses', operatorRoutes(env, store, db, lock));
    app.use('/api/operator', followUpOperatorRoutes(env, store, db, lock, now));
    app.use('/api/businesses/:businessId/google-calendar', googleConnectionRoutes(env, store, connections));
    app.get('/api/oauth/google/callback', async (req, res) => {
      res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
      const query = googleCallbackQuery.parse(req.query);
      res.json(await connections.callback(query.state, query.code, Boolean(query.error)));
    });
  }
  app.use(docsRoutes(now()));
  app.use((_req, _res, next) => next(new AppError('NOT_FOUND', 'Endpoint not found.', 404)));
  app.use(errorHandler(logger));
  return app;
}
