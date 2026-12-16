import { z } from 'zod';
import { APP_ID } from './constants';

/** GET /api/health on the admin port. */
export const adminHealthSchema = z.object({
  ok: z.literal(true),
  app: z.literal(APP_ID),
});
export type AdminHealth = z.infer<typeof adminHealthSchema>;

/** GET /sync/health on the sync port. */
export const syncHealthSchema = z.object({
  ok: z.literal(true),
  app: z.literal(APP_ID),
  /** Device protocol versions this server speaks. */
  protocolVersions: z.array(z.number().int().positive()),
});
export type SyncHealth = z.infer<typeof syncHealthSchema>;
