import { z } from 'zod';

/** Identifies a sync-link server in health responses; clients check it before they connect. */
export const APP_ID = 'sync-link';

/**
 * Version of the device protocol on the sync port. Bumped only for additions; a client sends the
 * version it speaks and the server answers in that version or refuses it.
 */
export const PROTOCOL_VERSION = 1;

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
