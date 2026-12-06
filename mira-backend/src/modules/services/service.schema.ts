import { z } from 'zod';
export const serviceId = z.string().trim().min(1).max(128);
export const serviceIds = z.array(serviceId).min(1).max(8).refine(ids => new Set(ids).size === ids.length, 'Service IDs must be distinct.');
export const serviceInput = z.object({ service_query: z.string().trim().min(2).max(500) }).strict();
