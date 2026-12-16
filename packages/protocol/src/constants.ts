// Constants the client libraries need at run time, in a module without zod: a bundled client
// (clients/cordova) leaves the schemas out.

/** Identifies a sync-link server in health responses; clients check it before they connect. */
export const APP_ID = 'sync-link';

/**
 * Version of the device protocol on the sync port. Bumped only for additions; a client sends the
 * version it speaks and the server answers in that version or refuses it.
 */
export const PROTOCOL_VERSION = 1;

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
