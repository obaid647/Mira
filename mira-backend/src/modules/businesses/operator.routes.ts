import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import type { Env } from '../../config/env.js';
import type { BookingLock, Store } from '../../types/domain.js';
import { authenticate, newSecret, secretHash } from '../../middleware/auth.js';
import { AppError } from '../../utils/errors.js';
import { z } from 'zod';
import { phoneSchema } from '../../utils/phone.js';
import { businessCreateSchema, businessUpdateSchema, serviceCreateSchema, serviceUpdateSchema, routingSchema, credentialSchema, identifier } from './operator.schema.js';

export function operatorRoutes(env: Env, store: Store, db: PrismaClient, lock: BookingLock) {
  const router = Router();
  router.use(authenticate(env, store, true));
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  const editDraft = <T>(businessId: string, update: () => Promise<T>) => lock.withBusinessLock(businessId, async assertHeld => {
    const business = await db.business.findUnique({ where: { id: businessId }, select: { activeConfigurationId: true } });
    if (business?.activeConfigurationId) {
      throw new AppError('CONFIGURATION_MANAGED_BY_IMPORT', 'Publish changes through the business import workflow.', 409);
    }
    assertHeld();
    return update();
  });
  router.get('/', async (_req, res) => res.json({ businesses: await db.business.findMany({ orderBy: { id: 'asc' } }) }));
  router.post('/', async (req, res) => {
    const input = businessCreateSchema.parse(req.body);
    const business = await db.business.create({ data: { ...input, operatingHours: input.operatingHours as Prisma.InputJsonObject, googleConnection: { create: { scopes: [] } } } });
    res.status(201).json(business);
  });
  router.use('/:businessId', async (req, _res, next) => {
    const id = identifier.parse(req.params.businessId);
    if (!await db.business.findUnique({ where: { id }, select: { id: true } })) throw new AppError('BUSINESS_NOT_FOUND', 'Business not found.', 404);
    next();
  });
  router.get('/:businessId', async (req, res) => {
    res.json(await db.business.findUnique({ where: { id: identifier.parse(req.params.businessId) }, include: { services: true, inboundNumbers: true } }));
  });
  router.patch('/:businessId', async (req, res) => {
    const id = identifier.parse(req.params.businessId), input = businessUpdateSchema.parse(req.body);
    const business = await editDraft(id, () => db.business.update({ where: { id }, data: input as Prisma.BusinessUpdateInput }));
    res.json(business);
  });
  router.post('/:businessId/services', async (req, res) => {
    const businessId = identifier.parse(req.params.businessId), data = serviceCreateSchema.parse(req.body);
    res.status(201).json(await editDraft(businessId, () => db.service.create({ data: { ...data, businessId, id: randomUUID() } })));
  });
  router.patch('/:businessId/services/:serviceId', async (req, res) => {
    const businessId = identifier.parse(req.params.businessId), id = identifier.parse(req.params.serviceId), data = serviceUpdateSchema.parse(req.body);
    res.json(await editDraft(businessId, () => db.service.update({ where: { id_businessId: { id, businessId } }, data })));
  });
  router.put('/:businessId/retell-routing', async (req, res) => {
    const businessId = identifier.parse(req.params.businessId), { agentId, numbers } = routingSchema.parse(req.body);
    await lock.withBusinessLock(businessId, async () => db.$transaction(async tx => {
      await tx.business.update({ where: { id: businessId }, data: { retellAgentId: agentId } });
      await tx.transferApproval.deleteMany({ where: { businessId } });
      await tx.businessPhoneNumber.deleteMany({ where: { businessId } });
      await tx.businessPhoneNumber.createMany({ data: numbers.map(number => ({ number, businessId })) });
    }));
    res.json({ agentId, numbers });
  });
  router.put('/:businessId/transfer-approval', async (req, res) => {
    const businessId = identifier.parse(req.params.businessId);
    const input = z.strictObject({ agentId: identifier, destination: phoneSchema,
      publicationRevision: z.number().int().positive(), stagingTestPassed: z.literal(true) }).parse(req.body);
    await lock.withBusinessLock(businessId, async assertHeld => {
      const business = await store.business(businessId);
      if (!business?.publication?.communications?.transfer || input.agentId !== business.retellAgentId
        || input.destination !== business.publication.communications.transferPhone
        || input.publicationRevision !== business.publication.revision
        || !Object.values(business.operatingHours).some(windows => windows.length)
        || await db.businessPhoneNumber.findUnique({ where: { number: input.destination } })) {
        throw new AppError('TRANSFER_APPROVAL_MISMATCH', 'Transfer approval does not match the current destination, agent and publication.', 409);
      }
      const data = { agentId: input.agentId, destination: input.destination, publicationRevision: input.publicationRevision, verifiedAt: new Date() };
      assertHeld();
      await db.transferApproval.upsert({ where: { businessId }, create: { businessId, ...data }, update: data });
    });
    res.status(204).end();
  });
  router.delete('/:businessId/transfer-approval', async (req, res) => {
    const businessId = identifier.parse(req.params.businessId);
    await lock.withBusinessLock(businessId, async () => db.transferApproval.deleteMany({ where: { businessId } }));
    res.status(204).end();
  });
  router.post('/:businessId/api-keys', async (req, res) => {
    const businessId = identifier.parse(req.params.businessId), input = credentialSchema.parse(req.body), secret = newSecret();
    const row = await db.businessApiKey.create({ data: { ...input, businessId, secretHash: secretHash(secret) }, select: { id: true, label: true, kind: true, createdAt: true } });
    res.status(201).json({ ...row, secret });
  });
  router.get('/:businessId/api-keys', async (req, res) => res.json({ credentials: await db.businessApiKey.findMany({ where: { businessId: identifier.parse(req.params.businessId) }, select: { id: true, label: true, kind: true, createdAt: true, revokedAt: true } }) }));
  router.delete('/:businessId/api-keys/:credentialId', async (req, res) => {
    const businessId = identifier.parse(req.params.businessId), id = identifier.parse(req.params.credentialId);
    await lock.withBusinessLock(businessId, async () => db.$transaction(async tx => {
      const result = await tx.businessApiKey.updateMany({ where: { id, businessId }, data: { revokedAt: new Date() } });
      if (!result.count) throw new AppError('NOT_FOUND', 'Credential not found.', 404);
      await tx.googleOAuthState.updateMany({ where: { businessId, credentialId: id, consumedAt: null }, data: { consumedAt: new Date() } });
    }));
    res.status(204).end();
  });
  return router;
}
