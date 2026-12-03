import { Router } from 'express';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import type { Store } from '../../types/domain.js';
import { authenticate, authorize, type AuthenticatedRequest } from '../../middleware/auth.js';
import type { GoogleConnectionService } from './oauth.service.js';
import { identifier } from '../../modules/businesses/operator.schema.js';

export function googleConnectionRoutes(env: Env, store: Store, service: GoogleConnectionService) {
  const router = Router({ mergeParams: true });
  router.use(authenticate(env, store));
  router.use((req: AuthenticatedRequest, res, next) => {
    authorize(req.principal, identifier.parse(req.params.businessId), 'management');
    res.setHeader('Cache-Control', 'no-store'); next();
  });
  router.get('/', async (req: AuthenticatedRequest, res) => res.json(await service.status(identifier.parse(req.params.businessId))));
  router.post('/connect', async (req: AuthenticatedRequest, res) => res.json(await service.connect(identifier.parse(req.params.businessId), req.principal!)));
  router.get('/calendars', async (req: AuthenticatedRequest, res) => res.json(await service.calendars(identifier.parse(req.params.businessId), z.string().max(2000).optional().parse(req.query.page_token))));
  router.put('/calendar', async (req: AuthenticatedRequest, res) => {
    const input = z.object({ calendar_id: z.string().trim().min(1).max(1024) }).strict().parse(req.body);
    res.json(await service.select(identifier.parse(req.params.businessId), input.calendar_id));
  });
  router.delete('/', async (req: AuthenticatedRequest, res) => res.json(await service.disconnect(identifier.parse(req.params.businessId))));
  return router;
}
export const googleCallbackQuery = z.object({ state: z.string().min(1).max(200), code: z.string().min(1).max(4000).optional(), error: z.string().max(500).optional() });
