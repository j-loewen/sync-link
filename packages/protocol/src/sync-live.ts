import { z } from 'zod';

/**
 * Device protocol: live notifications (WebSocket, GET /sync/v1/live on the sync port). Only a
 * hint to sync now: the data always comes by handshake, push and pull. See docs/protocol.md.
 */

/** Client → server. */
export const liveClientMessageSchema = z.discriminatedUnion('type', [
  /** The device token, for clients that cannot send an Authorization header with the upgrade (browsers). */
  z.object({ type: z.literal('auth'), token: z.string().min(1) }),
  /** Answered with `pong`: lets clients that cannot see WebSocket pings notice a dead connection. */
  z.object({ type: z.literal('ping') }),
]);
export type LiveClientMessage = z.infer<typeof liveClientMessageSchema>;

export type LiveSyncReason =
  /** Rows of the device's tables changed (by other applications, devices or the admin). */
  | 'changes'
  /** What the device gets changed: a new profile version, the user's values or profile, change tracking. */
  | 'profile';

/** Server → client. */
export type LiveServerMessage =
  /** Signed in: sync now (changes made while not connected were not announced). */
  | { type: 'hello'; serverTime: string; protocolVersion: number }
  /** Sync now. */
  | { type: 'sync'; reason: LiveSyncReason }
  | { type: 'pong' };

/** WebSocket close codes (the close reason carries the error code, e.g. "device_blocked"). */
export const LIVE_CLOSE = {
  /** Not JSON or not a known message. */
  badMessage: 4400,
  /** No, unknown or revoked token: sign in again. Do not reconnect before that. */
  invalidToken: 4401,
  /** Blocked device or disabled user: do not reconnect. */
  forbidden: 4403,
  /** No `auth` message in time. */
  authTimeout: 4408,
  /** The same device connected again; this connection is closed. Do not reconnect from it. */
  replaced: 4409,
} as const;
