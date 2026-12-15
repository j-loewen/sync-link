/**
 * Why a call failed. `code` is the server's error code (docs/protocol.md), or one of the client's:
 * - `offline`: the server could not be reached; try again later (nothing is lost).
 * - `not_signed_in`: no device token; call `login()`.
 * - `pending_changes`: another user cannot sign in while this one's changes are not sent.
 * - `bad_response`: the server answered something unexpected.
 * Local writes the client refuses throw a `LocalWriteError` instead.
 */
export class SyncError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number | null = null,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'SyncError';
  }

  /** The device must sign in again: its token is unknown or was revoked. */
  get signedOut(): boolean {
    return this.code === 'invalid_token' || this.code === 'not_signed_in';
  }

  /** The admin stopped this device or user: syncing again does not help. */
  get stopped(): boolean {
    return this.code === 'device_blocked' || this.code === 'user_disabled';
  }

  /** Trying again later may work (network, server or its database not available). */
  get temporary(): boolean {
    return this.code === 'offline' || this.status === 503 || this.status === 429 || (this.status !== null && this.status >= 500);
  }
}

/**
 * A local change the client refuses, before anything is stored: `unknown_table`, `unknown_column`,
 * `not_writable` (the table or column only comes from the server), `key_change`, `invalid_value`,
 * `required`, `row_exists`, `row_missing`.
 */
export class LocalWriteError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'LocalWriteError';
  }
}

/** The server wants a new handshake (409 handshake_required): the sync run starts again. */
export class HandshakeRequired extends Error {}
