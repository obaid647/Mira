import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import type { Env } from '../config/env.js';
import type { Store } from '../types/domain.js';
import { AppError } from '../utils/errors.js';
export type Permission = 'tools' | 'management' | 'operator';
export interface Principal { credentialId: string; businessId: string | null; permissions: Permission[] }
export type AuthenticatedRequest = Request & { principal?: Principal };
export const secretHash = (secret: string) => createHash('sha256').update(secret).digest('hex');
export const newSecret = () => randomBytes(32).toString('base64url');
export const unauthorized = () => new AppError('UNAUTHORIZED', 'Unauthorized request.', 401);
export function authorize(principal: Principal | undefined, businessId: unknown, permission: Permission): void {
  if (!principal) throw unauthorized();
  if (principal.permissions.includes('operator') && permission !== 'tools') return;
  if (principal.businessId !== businessId || !principal.permissions.includes(permission)) throw unauthorized();
}
export function authenticate(env: Env, store: Store, operatorOnly = false): RequestHandler {
  return async (req: AuthenticatedRequest, _res, next) => {
    try {
      const operator = req.get('x-operator-key');
      if (operator !== undefined) {
        if (!timingSafeEqual(Buffer.from(secretHash(operator)), Buffer.from(secretHash(env.OPERATOR_API_KEY)))) throw unauthorized();
        req.principal = { credentialId: 'operator', businessId: null, permissions: ['operator'] };
      } else {
        if (operatorOnly) throw unauthorized();
        const key = await store.apiCredential(secretHash(req.get('x-api-key') ?? ''));
        if (!key || key.revokedAt || !['tools', 'management'].includes(key.kind)) throw unauthorized();
        req.principal = { credentialId: key.id, businessId: key.businessId, permissions: [key.kind as Permission] };
      }
      next();
    } catch (error) { next(error); }
  };
}
