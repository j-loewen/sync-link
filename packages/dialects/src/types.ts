import type { DbSchema, DbType, TrackingInfo } from '@sync-link/protocol';

/** Connection settings of the target database, from DB_* environment variables. */
export type DialectSettings = { type: 'sqlite'; file: string };

/** A problem with the target database that the admin can fix; `message` says how. */
export class DialectError extends Error {
  constructor(
    /**
     * The database's: db_not_found, db_access, db_invalid, db_unavailable.
     * The request's: filter_invalid (the admin's filter SQL), table_missing, no_primary_key.
     */
    readonly code: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

/** A table of the target database. */
export interface TableRef {
  /** Null where the database has no schemas (SQLite). */
  schema: string | null;
  name: string;
}

/** A value bound to a filter variable. */
export type FilterParam = string | number | boolean | null;
/** A value bound to a query: filter variables, keys. */
export type SqlValue = FilterParam | bigint | Uint8Array;

/**
 * A row filter (SQL condition) split at its variables: `sql.length === params.length + 1`. Each
 * adapter joins the pieces with its own placeholders; values are never pasted into the SQL.
 */
export interface SqlFilter {
  sql: string[];
  params: SqlValue[];
}

/** A page of a table's rows in key order, for a device's snapshot. */
export interface SnapshotQuery {
  table: TableRef;
  /** Columns to return (the key columns among them). */
  columns: string[];
  /** Primary key columns, in key order. */
  key: string[];
  /** Key of the last row of the previous page; null: from the start. */
  after: SqlValue[] | null;
  filter: SqlFilter | null;
  limit: number;
}

/** A table whose recorded changes a device gets. */
export interface ChangeQuery {
  table: TableRef;
  columns: string[];
  key: string[];
  filter: SqlFilter | null;
}

export interface RecordedChange {
  /** Index into the queried tables. */
  table: number;
  version: number;
  /** Device that made the change through sync-link; null: anyone else. */
  origin: string | null;
  /** Key values, in key order. */
  key: unknown[];
  /** Current values of the columns, null when the row is gone or does not match the filter (any more). */
  row: unknown[] | null;
}

export interface RecordedChanges {
  /** In version order. */
  changes: RecordedChange[];
  /** Version of the last change returned, else the `after` asked for. */
  cursor: number;
  more: boolean;
}

export interface PreviewQuery {
  table: TableRef;
  columns: string[];
  /** Usually the primary key. */
  orderBy: string[];
  /** Null: all rows. */
  filter: SqlFilter | null;
  limit: number;
}

export interface PreviewRows {
  /** Values in the order of `columns`, as the driver returns them. */
  rows: unknown[][];
  /** Rows matching the filter. */
  matching: number;
  /** Rows in the table. */
  total: number;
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
  /**
   * Checks a row filter without running it: null when the database accepts it, else the
   * database's message (syntax error, unknown column, more than one statement, not read-only).
   */
  checkFilter(table: TableRef, filter: SqlFilter): Promise<string | null>;
  /** The first rows of a table that match a filter, and counts. Throws DialectError filter_invalid for a bad filter. */
  previewRows(query: PreviewQuery): Promise<PreviewRows>;

  /** Rows of a table after a key, in key order, that match the filter. Values in the order of `columns`. */
  snapshotRows(query: SnapshotQuery): Promise<unknown[][]>;
  /**
   * Changes recorded after a version in any of the tables (untracked ones have none), the oldest
   * first, at most `limit`, read consistently (one read transaction), each with the row as it is now.
   */
  readChanges(tables: ChangeQuery[], after: number, limit: number): Promise<RecordedChanges>;

  /** sync-link's change tracking objects and their state. Never changes anything. */
  trackingStatus(): Promise<TrackingInfo>;
  /**
   * Tracks a table's changes: creates the base objects if needed, then the table's tracking
   * table and triggers. On a tracked table it reinstalls them (repair); changes recorded before
   * are dropped and the table's `sinceVersion` moves on.
   */
  installTracking(table: TableRef): Promise<void>;
  /** Removes a table's triggers and tracking table. */
  uninstallTracking(table: TableRef): Promise<void>;
  /** Removes every sync-link object (`_sl_*`) from the database. */
  removeTracking(): Promise<void>;
  close(): Promise<void>;
}

/** Name prefix of everything sync-link creates in the target database. */
export const META_PREFIX = '_sl_';
