import type { DbSchema, DbType } from '@sync-link/protocol';

/** Connection settings of the target database, from DB_* environment variables. */
export type DialectSettings = { type: 'sqlite'; file: string };

/** A problem with the target database that the admin can fix; `message` says how. */
export class DialectError extends Error {
  constructor(
    /** db_not_found, db_access, db_invalid, db_unavailable */
    readonly code: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

/**
 * One adapter per database type. Everything that differs between databases lives behind this
 * interface; the server never writes vendor-specific SQL itself. All methods are async because
 * most drivers are, even where SQLite is not.
 *
 * The target database belongs to other applications too: an adapter must not change its
 * settings (journal mode, collation, ...) and must only touch sync-link's own `_sl_*` objects.
 */
export interface Dialect {
  readonly type: DbType;
  /** What is connected to, without secrets (file path or host:port/database). */
  readonly target: string;
  /** Opens the connection (or pool); throws DialectError with a readable message. */
  connect(): Promise<void>;
  /** Checks the connection; returns the server's version string. */
  ping(): Promise<{ version: string }>;
  /** Tables, columns, keys and types, without sync-link's own `_sl_*` objects. */
  introspect(): Promise<DbSchema>;
  close(): Promise<void>;
}

/** Name prefix of everything sync-link creates in the target database. */
export const META_PREFIX = '_sl_';
