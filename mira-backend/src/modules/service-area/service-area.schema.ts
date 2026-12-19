import { z } from 'zod';

const place = z.string().trim().min(1).max(100);
export const serviceLocation = z.strictObject({
  country: z.string().trim().regex(/^[A-Za-z]{2}$/), region: place.optional(), city: place.optional(),
  postal_code: z.string().trim().max(24).regex(/^[A-Za-z0-9][A-Za-z0-9\s-]*$/).optional(),
});
