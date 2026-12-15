import { z } from 'zod';

/**
 * Device protocol: sign-in (sync port, /sync/v1). A device signs in once with its user's
 * credentials and gets a token; it sends `Authorization: Bearer <token>` with every request.
 * Tokens do not expire (devices may be offline for weeks); the admin can revoke or block them.
 */

/** POST /sync/v1/login */
export const deviceLoginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(256),
  /**
   * Stable id of this app installation, generated once by the client library (e.g. a UUID) and
   * kept with its local database. Signing in again with the same id replaces the old token.
   */
  deviceId: z.string().trim().min(1).max(128),
  /** Shown to the admin, e.g. "Anna's tablet". */
  deviceName: z.string().trim().min(1).max(100),
  platform: z.string().trim().max(50).default(''),
  clientVersion: z.string().trim().max(50).default(''),
});
export type DeviceLoginInput = z.input<typeof deviceLoginSchema>;

export interface DeviceUser {
  id: string;
  username: string;
  displayName: string;
}

export interface DeviceLoginResult {
  /** Secret; store it with the local database. Shown only once. */
  token: string;
  device: { id: string; name: string };
  user: DeviceUser;
}

/** GET /sync/v1/me: checks the token. */
export interface DeviceMe {
  device: { id: string; name: string };
  user: DeviceUser;
}
