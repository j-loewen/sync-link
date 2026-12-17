import { z } from 'zod';
import type { LogicalType } from './logical-types';

/** Database types sync-link can connect to (DB_TYPE). */
export const DB_TYPES = ['sqlite', 'postgres', 'mysql', 'mssql', 'oracle'] as const;
export type DbType = (typeof DB_TYPES)[number];

/** GET /api/database, POST /api/database/check */
export interface DatabaseStatus {
  /** not_configured: DB_TYPE is not set. error: configured, but not usable (see `error`). */
  state: 'not_configured' | 'connected' | 'error';
  type: DbType | null;
  /** What is connected to, without secrets: a file path, or host:port/database. */
  target: string | null;
  /** Readable reason when state is "error". */
  error: string | null;
  /** E.g. "SQLite 3.50.4". */
  serverVersion: string | null;
  /** When the connection was last checked (ISO 8601). */
  checkedAt: string | null;
}

export interface DbColumn {
  name: string;
  /** The type as the database declares it, e.g. "VARCHAR(50)". */
  nativeType: string;
  /** Null when the native type cannot be synchronized (shown as unsupported). */
  type: LogicalType | null;
  nullable: boolean;
  /** The default as the database states it (an SQL expression), or null. */
  default: string | null;
  /** The database assigns the value on insert (auto-increment / identity / rowid alias). */
  autoIncrement: boolean;
  /** Computed by the database; can never be written. */
  generated: boolean;
}

export interface DbForeignKey {
  columns: string[];
  refSchema: string | null;
  refTable: string;
  refColumns: string[];
}

export interface DbTable {
  /** Database schema (e.g. "dbo", "public"); null where the database has none (SQLite). */
  schema: string | null;
  name: string;
  columns: DbColumn[];
  /** Empty when the table has no primary key: such tables cannot be synchronized. */
  primaryKey: string[];
  foreignKeys: DbForeignKey[];
  /** Unique constraints/indexes besides the primary key. */
  uniqueKeys: string[][];
}

/** GET /api/database/schema: the tables of the target database (sync-link's own _sl_* objects excluded). */
export interface DbSchema {
  tables: DbTable[];
}

/**
 * How the database's applications mark deleted rows instead of removing them: rows with `value` in
 * `column` count as deleted. It applies to the tables of sync profiles that have the column, from the
 * next publishing on; each table can differ (ProfileTable.softDelete). The value is text, read as
 * the column's type ("1" for a boolean too).
 */
export const softDeleteSettingSchema = z
  .object({ enabled: z.boolean(), column: z.string().trim().max(128).default(''), value: z.string().trim().max(200).default('') })
  .refine((s) => !s.enabled || s.column !== '', { path: ['column'], message: 'Required' })
  .refine((s) => !s.enabled || s.value !== '', { path: ['value'], message: 'Required' });
export type SoftDeleteSetting = z.infer<typeof softDeleteSettingSchema>;

/** GET, PUT /api/database/soft-delete */
export interface SoftDeleteDto {
  setting: SoftDeleteSetting;
  /** Profiles whose published version does something else with deleted rows: they must be published again. */
  outdated: { id: string; name: string }[];
}
