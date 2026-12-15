import { Router } from 'express';
import { z } from 'zod';
import type { FollowUpState, PrismaClient } from '../../generated/prisma/client.js';
import type { Env } from '../../config/env.js';
import type { BookingLock, Store } from '../../types/domain.js';
import { authenticate } from '../../middleware/auth.js';
import { AppError } from '../../utils/errors.js';
import { identifier } from '../businesses/operator.schema.js';
import { queuedSms } from '../notifications/appointment-notifications.js';

const states = ['PENDING', 'ACKNOWLEDGED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'] as const;
const moves: Record<FollowUpState, FollowUpState[]> = {
  PENDING: ['ACKNOWLEDGED', 'CANCELLED'],
  ACKNOWLEDGED: ['IN_PROGRESS', 'CANCELLED'],
  IN_PROGRESS: ['COMPLETED', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: [],
};
const selectedNotification = { id: true, state: true, eventKey: true, errorCode: true, twilioSid: true,
  createdAt: true, availableAt: true, completedAt: true, attempts: true } as const;
const list = { business_id: identifier.optional(), limit: z.coerce.number().int().min(1).max(100).default(25),
  before: z.iso.datetime({ offset: true }).optional() };
const notFound = () => new AppError('NOT_FOUND', 'Staff follow-up not found.', 404);

export function followUpOperatorRoutes(env: Env, store: Store, db: PrismaClient, lock: BookingLock, now: () => Date) {
  const router = Router();
  router.use(authenticate(env, store, true));
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.get('/follow-ups', async (req, res) => {
    const query = z.strictObject({ ...list, status: z.enum(states).optional() }).parse(req.query);
    res.json({ follow_ups: await db.staffFollowUp.findMany({
      where: { businessId: query.business_id, status: query.status, createdAt: query.before ? { lt: new Date(query.before) } : undefined },
      take: query.limit, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, businessId: true, reason: true, status: true, createdAt: true, updatedAt: true },
    }) });
  });
  router.get('/follow-ups/:id', async (req, res) => {
    const { business_id } = z.strictObject({ business_id: identifier }).parse(req.query);
    const record = await db.staffFollowUp.findFirst({
      where: { businessId: business_id, id: z.uuid().parse(req.params.id) },
      include: { history: { orderBy: { createdAt: 'asc' } }, services: { select: { serviceId: true } },
        notifications: { select: selectedNotification, orderBy: { createdAt: 'asc' } } },
    });
    if (!record) throw notFound();
    const { fingerprint: _fingerprint, ...result } = record;
    res.json(result);
  });
  router.patch('/follow-ups/:id', async (req, res) => {
    const { business_id, status } = z.strictObject({ business_id: identifier, status: z.enum(states) }).parse(req.body);
    const id = z.uuid().parse(req.params.id);
    const next = await lock.withBusinessLock(business_id, async assertHeld => db.$transaction(async tx => {
      const current = await tx.staffFollowUp.findFirst({ where: { id, businessId: business_id } });
      if (!current) throw notFound();
      if (current.status === status) return status;
      if (!moves[current.status].includes(status)) throw new AppError('FOLLOWUP_STATUS_CONFLICT', 'This status transition is unavailable.', 409);
      assertHeld();
      await tx.staffFollowUp.update({ where: { id }, data: { status, updatedAt: now() } });
      await tx.followUpHistory.create({ data: { businessId: business_id, followUpId: id, status, actor: 'operator', createdAt: now() } });
      if (status === 'CANCELLED' || status === 'COMPLETED') await tx.smsNotification.updateMany({
        where: { businessId: business_id, followUpId: id, state: { in: [...queuedSms] }, dispatchStartedAt: null },
        data: { state: 'INVALIDATED', completedAt: now(), errorCode: 'FOLLOWUP_CLOSED' },
      });
      return status;
    }));
    res.json({ id, status: next });
  });
  router.get('/notifications', async (req, res) => {
    const query = z.strictObject({ ...list, follow_up_id: z.uuid().optional(),
      state: z.enum(['SCHEDULED', 'PENDING', 'CLAIMED', 'ACCEPTED', 'DELIVERED', 'FAILED', 'UNDELIVERED', 'SUPPRESSED', 'INVALIDATED', 'UNKNOWN']).optional(),
    }).parse(req.query);
    res.json({ notifications: await db.smsNotification.findMany({
      where: { businessId: query.business_id, followUpId: query.follow_up_id, state: query.state,
        createdAt: query.before ? { lt: new Date(query.before) } : undefined },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: query.limit,
      select: { ...selectedNotification, businessId: true, appointmentId: true, followUpId: true },
    }) });
  });
  return router;
}
