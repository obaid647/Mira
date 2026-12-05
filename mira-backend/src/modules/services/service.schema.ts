import { z } from 'zod';
export const serviceInput = z.object({ service_query: z.string().trim().min(2).max(500) }).strict();
