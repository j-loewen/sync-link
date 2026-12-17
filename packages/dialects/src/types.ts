import type { DbSchema, DbType, LogicalType, TrackingInfo, WireValue } from '@sync-link/protocol';

/** Connection settings of a PostgreSQL target database. */
export interface PostgresSettings {
  type: 'postgres';
  /** DB_URL (postgres://user:password@host:port/database?...); when set, the other connection fields are not used. */
  url: string | null;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  /** DB_SSL: off, on (the server's certificate is verified), no-verify. */
  ssl: 'off' | 'on' | 'no-verify';
  /** DB_META_SCHEMA: the schema of sync-link's own `_sl_*` objects (created if missing). */
  metaSchema: string;
}

/** Connection settings of a MySQL or MariaDB target database (one adapter; the server's version decides the details). */
export interface MysqlSettings {
  type: 'mysql';
  /** DB_URL (mysql://user:password@host:port/database); when set, the other connection fields are not used. */
  url: string | null;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  /** DB_SSL: off, on (the server's certificate is verified), no-verify. */
  ssl: 'off' | 'on' | 'no-verify';
  /** DB_META_SCHEMA: the database of sync-link's own `_sl_*` tables; null: the target database itself. */
  metaSchema: string | null;
}

/** Connection settings of a SQL Server (or Azure SQL) target database; SQL Server sign-in only. */
export interface MssqlSettings {
  type: 'mssql';
  /**
   * DB_URL: mssql://user:password@host:port/database, or an ADO.NET connection string
   * (Server=...;Database=...;User Id=...;Password=...); when set, the other connection fields are not used.
   */
  url: string | null;
  host: string;
  /** Null: the instance's port (SQL Server Browser) or 1433. */
  port: number | null;
  /** Named instance (DB_HOST host\instance); null: the default instance. */
  instance: string | null;
  database: string;
  user: string;
  password: string;
  /** DB_SSL: off, on (encrypted, the server's certificate is verified), no-verify (encrypted, any certificate). */
  ssl: 'off' | 'on' | 'no-verify';
  /** DB_META_SCHEMA: the schema of sync-link's own `_sl_*` objects (created if missing). */
  metaSchema: string;
}

/** Connection settings of an Oracle Database (19c+) target database. */
export interface OracleSettings {
  type: 'oracle';
  /**
   * DB_URL: an Oracle connect string (Easy Connect such as host:1521/service or
   * tcps://host:2484/service, or a (DESCRIPTION=...) descriptor), or
   * oracle://user:password@host:port/service. When set, host, port and database are not used;
   * user and password are, unless the oracle:// URL has them.
   */
  url: string | null;
  host: string;
  port: number;
  /** DB_NAME: the service name (FREEPDB1, ORCLPDB1, ...). */
  database: string;
  user: string;
  password: string;
  /** DB_SSL: off, on (TLS, the server's certificate is verified), no-verify (TLS without matching the server's name). */
  ssl: 'off' | 'on' | 'no-verify';
  /** DB_META_SCHEMA: an existing schema (user) for sync-link's own `_sl_*` objects; null: the connecting user's own schema. */
  metaSchema: string | null;
}

/** Connection settings of the target database, from DB_* environment variables. */
export type DialectSettings = { type: 'sqlite'; file: string } | PostgresSettings | MysqlSettings | MssqlSettings | OracleSettings;

/** A problem with the target database that the admin can fix; `message` says how. */
export class DialectError extends Error {
  constructor(
    /**
     * The database's: db_not_found, db_access, db_invalid, db_unavailable.
     * The request's: filter_invalid (the admin's filter SQL), query_invalid (the admin's query), table_missing,
     * no_primary_key.
     * A write session's: write_failed (the database refused one change: constraint, trigger, ...).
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
  /**
   * Null where the database has no schemas (SQLite); for PostgreSQL null means the connection's
   * current schema, for SQL Server the user's default schema. MySQL: the connected database's
   * tables, always null.
   */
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
  /** Leaves out the rows with this value in a column (marked as deleted); empty (NULL) columns stay. */
  without?: { column: string; value: string | number | boolean };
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

/** A device's value for a column, with the column's logical type: the adapter stores it its database's way. */
export interface TypedValue {
  column: string;
  type: LogicalType;
  value: WireValue;
}

/** A row's key as the database stores it (from `readRow`, `insert`). */
export interface RowKey {
  columns: string[];
  values: unknown[];
}

export interface CurrentRow {
  key: RowKey;
  /** Values of the columns asked for, as the driver returns them. */
  values: unknown[];
  /** The row's last recorded change (tracking), ISO 8601; null when none is recorded. */
  changedAt: string | null;
}

/**
 * One write transaction (`Dialect.session`), recorded with the origin given: a device's pushed
 * batch, or an admin's decision. Everything in it commits together, or nothing does.
 */
export interface WriteSession {
  /**
   * A row by a key as devices know it (wire values: guids and datetimes may be written
   * differently in the database; the adapter finds the row anyway); null when there is none.
   */
  readRow(table: TableRef, key: TypedValue[], columns: string[]): Promise<CurrentRow | null>;
  /** Whether the row matches a filter (null: every row does). */
  matches(table: TableRef, key: RowKey, filter: SqlFilter | null): Promise<boolean>;
  /** Inserts a row; the database fills in the columns not given. Returns the row's key. */
  insert(table: TableRef, values: TypedValue[], key: string[]): Promise<RowKey>;
  update(table: TableRef, key: RowKey, values: TypedValue[]): Promise<void>;
  delete(table: TableRef, key: RowKey): Promise<void>;
  /**
   * Runs the writes of one change: when `work` throws, only they are undone. Database refusals
   * (constraints, other applications' triggers, ...) become DialectError write_failed.
   */
  change<T>(work: () => Promise<T>): Promise<T>;
  /** The stored result of a device's batch; null when it was not applied yet. */
  batchResult(device: string, batchId: string): Promise<string | null>;
  saveBatchResult(device: string, batchId: string, result: string): Promise<void>;
  /** The key the database gave a row a device inserted with a temporary key. */
  mappedKey(device: string, table: TableRef, temporary: string): Promise<string | null>;
  saveMappedKey(device: string, table: TableRef, temporary: string, key: string): Promise<void>;
}

/** What changed since a version, for telling connected devices (cheap enough to ask every few seconds). */
export interface ChangeSummary {
  /** The change counter; null when change tracking is not installed. */
  version: number | null;
  installationId: string | null;
  /** Tracked tables with changes after the version asked for, and who made them (device ids; null: anyone else). */
  tables: { table: TableRef; origins: (string | null)[] }[];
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

/** What an admin's query returned (QueryRows). */
export interface QueryResult {
  columns: string[];
  /** Values in the order of `columns`, as the driver returns them. */
  rows: unknown[][];
  /** More rows than the limit: only the first ones are in `rows`. */
  truncated: boolean;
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

  /**
   * Runs a query the admin wrote (the external user source), read-only: at most `limit` rows.
   * Throws DialectError query_invalid when it does not run, is more than one statement, returns
   * no rows (not a query) or would write.
   */
  runQuery(sql: string, limit: number): Promise<QueryResult>;

  /** Rows of a table after a key, in key order, that match the filter. Values in the order of `columns`. */
  snapshotRows(query: SnapshotQuery): Promise<unknown[][]>;
  /**
   * Changes recorded after a version in any of the tables (untracked ones have none), the oldest
   * first, at most `limit`, read consistently (one read transaction), each with the row as it is now.
   */
  readChanges(tables: ChangeQuery[], after: number, limit: number): Promise<RecordedChanges>;

  /**
   * Runs `work` in one write transaction; its changes are recorded with `origin` (a device id, so
   * that device is not sent them back; null: like any other application's). Commits when `work`
   * returns, rolls back when it throws.
   */
  session<T>(origin: string | null, work: (session: WriteSession) => Promise<T>): Promise<T>;

  /**
   * The change counter and the tables changed after `after`. Never changes the database's data
   * (an adapter may number recorded changes first: sync-link's own objects only).
   */
  changedSince(after: number): Promise<ChangeSummary>;

  /** sync-link's change tracking objects and their state. Never changes the database's data (see changedSince). */
  trackingStatus(): Promise<TrackingInfo>;
  /**
   * Tracks a table's changes: creates the base objects if needed, then the table's tracking
   * table and triggers. On a tracked table it reinstalls them (repair); changes recorded before
   * are dropped and the table's `sinceVersion` moves on.
   */
  installTracking(table: TableRef): Promise<void>;
  /** Removes a table's triggers and tracking table. */
  uninstallTracking(table: TableRef): Promise<void>;
  /**
   * Removes recorded deletes up to a version (every device that keeps pulling has them) and
   * notes that version as `prunedVersion` (it only grows). Returns how many were removed.
   */
  pruneDeleted(upTo: number): Promise<number>;
  /** Removes every sync-link object (`_sl_*`) from the database. */
  removeTracking(): Promise<void>;
  close(): Promise<void>;
}

/** Name prefix of everything sync-link creates in the target database. */
export const META_PREFIX = '_sl_';
