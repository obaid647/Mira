import { z } from 'zod';
import { businessConfigSchema } from './business.schema.js';

export const identifier = z.string().trim().min(1).max(128);
export const phoneNumber = z.string().regex(/^\+[1-9]\d{7,14}$/);
export const businessCreateSchema = businessConfigSchema.extend({
  id: identifier, name: z.string().trim().min(1).max(200), phoneNumber,
  address: z.string().trim().min(1).max(1000), serviceArea: z.array(z.string().trim().min(1).max(200)).max(100),
  receptionistInstructions: z.string().max(20000).default(''), isSampleData: z.boolean().default(false),
}).strict();
export const businessUpdateSchema = businessCreateSchema.omit({ id: true }).partial().strict();
export const serviceCreateSchema = z.object({
  name: z.string().trim().min(1).max(200), description: z.string().trim().min(1).max(2000),
  aliases: z.array(z.string().trim().min(1).max(200)).max(100), durationMinutes: z.number().int().min(1).max(1440),
  price: z.string().regex(/^\d{1,8}(\.\d{1,2})?$/).nullable().default(null),
  active: z.boolean().default(true), emergencyEligible: z.boolean().default(false),
}).strict();
export const serviceUpdateSchema = serviceCreateSchema.partial().strict();
export const routingSchema = z.object({ agentId: z.string().trim().min(1).max(200).nullable(), numbers: z.array(phoneNumber).max(50).refine(a => new Set(a).size === a.length) }).strict();
export const credentialSchema = z.object({ label: z.string().trim().min(1).max(100), kind: z.enum(['tools', 'management']) }).strict();
