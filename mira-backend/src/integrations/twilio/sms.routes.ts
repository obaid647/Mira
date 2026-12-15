import { Router, urlencoded } from 'express';
import twilio from 'twilio';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import type { BookingLock } from '../../types/domain.js';
import { unauthorized } from '../../middleware/auth.js';
import { AppError } from '../../utils/errors.js';
import { phoneSchema } from '../../utils/phone.js';
import { NotificationRepository, recipientResource } from '../../modules/notifications/notification.repository.js';
import type { SmsSender } from './sms.service.js';

const sid = z.string().regex(/^(SM|MM)[a-f0-9]{32}$/i);
const inbound = z.object({
  MessageSid: sid, From: phoneSchema, To: phoneSchema, OptOutType: z.string().optional(), Body: z.string().optional(),
});
const callback = z.object({
  MessageSid: sid, MessageStatus: z.string().max(40), ErrorCode: z.string().regex(/^\d{0,8}$/).optional(),
});
const stop = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'REVOKE', 'OPTOUT']);
const start = new Set(['START', 'UNSTOP']);

export function twilioSmsRoutes(env: Env, repository: NotificationRepository, lock: BookingLock, sender?: SmsSender, now = () => new Date()) {
  const router = Router();
  router.use(urlencoded({ extended: false, limit: '32kb', parameterLimit: 100 }));
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const signature = req.get('x-twilio-signature');
    if (!env.TWILIO_WEBHOOK_ORIGIN || !env.TWILIO_AUTH_TOKEN || !signature || !req.is('application/x-www-form-urlencoded')
      || !req.body || req.body.AccountSid !== env.TWILIO_ACCOUNT_SID
      || !twilio.validateRequest(env.TWILIO_AUTH_TOKEN, signature, env.TWILIO_WEBHOOK_ORIGIN + req.originalUrl, req.body)) {
      throw unauthorized();
    }
    next();
  });
  router.post('/inbound', async (req, res) => {
    const message = inbound.parse(req.body);
    if (message.To !== env.TWILIO_PHONE_NUMBER) throw unauthorized();
    const keyword = message.OptOutType ?? message.Body?.trim().toUpperCase() ?? '';
    if (stop.has(keyword) || start.has(keyword)) {
      const isStop = stop.has(keyword);
      await lock.withLock(recipientResource(message.To, message.From), async assertHeld => {
        let providerTime: Date | undefined;
        try {
          const received = await sender?.readMessage?.(message.MessageSid);
          if (received?.sid === message.MessageSid && received.from === message.From && received.to === message.To
            && received.status === 'received' && Number.isFinite(+received.dateCreated)) providerTime = received.dateCreated;
        } catch { /* A signed STOP still applies when the Message API is unavailable. */ }
        if (!isStop && !providerTime) throw new AppError('SMS_PROVIDER_UNAVAILABLE', 'The sender preference could not be verified.', 503);
        assertHeld();
        if (isStop) await repository.suppressSender(message.To, message.From, now(), message.MessageSid, providerTime);
        else await repository.restoreSender(message.To, message.From, message.MessageSid, providerTime!, now(), sender?.readMessage?.bind(sender));
      });
    }
    res.type('text/xml').send('<Response/>');
  });
  router.post('/status', async (req, res) => {
    const message = callback.parse(req.body);
    const submission = z.uuid().optional().parse(req.query.submission);
    await repository.providerCallback(submission, message.MessageSid, message.MessageStatus,
      message.ErrorCode ? 'TWILIO_' + message.ErrorCode : undefined);
    res.status(200).end();
  });
  return router;
}
