import { z } from 'zod';
import type { VariableValue } from './admin-users';
import type { PublishedSchema, SchemaDiff } from './schema';

/**
 * Sync profiles: which tables, columns and rows a user's devices get, and in which direction
 * changes flow. Designed in the admin web UI; published versions are sent to devices (5b).
 */

/** Direction of a table: what flows where. */
export const SYNC_DIRECTIONS = ['serverToClient', 'clientToServer', 'twoWay'] as const;
export type SyncDirection = (typeof SYNC_DIRECTIONS)[number];

/**
 * A column's mode; it narrows its table's direction, never widens it.
 * - inherit: as the table
 * - readOnly: server → client only; devices may not change it (e.g. a price set by the ERP)
 * - clientOwned: client → server only; the server never overwrites it on the device
 * - twoWay: both ways (only in two-way tables)
 */
export const COLUMN_MODES = ['inherit', 'readOnly', 'clientOwned', 'twoWay'] as const;
export type ColumnMode = (typeof COLUMN_MODES)[number];

/** Decides a real conflict: the same column changed on the server and on a device to different values. */
export const CONFLICT_POLICIES = ['serverWins', 'clientWins', 'lastWriteWins', 'manual'] as const;
export type ConflictPolicy = (typeof CONFLICT_POLICIES)[number];

export const profileColumnSchema = z.object({
  /** Column in the server database. */
  name: z.string().min(1).max(128),
  /** Column name on the device. */
  clientName: z.string().max(64),
  mode: z.enum(COLUMN_MODES).default('inherit'),
  /** Overrides the table's policy for this column; null = the table's. */
  conflictPolicy: z.enum(CONFLICT_POLICIES).nullable().default(null),
});
export type ProfileColumn = z.infer<typeof profileColumnSchema>;

/**
 * What happens to rows a device deletes, and which rows count as deleted (SoftDeleteSetting):
 * - default: the database's setting, if the table has its column
 * - on: marked as deleted; `column` and `value` null = those of the database's setting
 * - off: really deleted
 */
export const SOFT_DELETE_MODES = ['default', 'on', 'off'] as const;
export type SoftDeleteMode = (typeof SOFT_DELETE_MODES)[number];
export const tableSoftDeleteSchema = z.object({
  mode: z.enum(SOFT_DELETE_MODES),
  column: z.string().trim().max(128).nullable().default(null),
  value: z.string().trim().max(200).nullable().default(null),
});
export type TableSoftDelete = z.infer<typeof tableSoftDeleteSchema>;

export const profileTableSchema = z.object({
  /** Database schema of the server table (null where the database has none, e.g. SQLite). */
  schema: z.string().max(128).nullable().default(null),
  name: z.string().min(1).max(128),
  /** Table name on the device. */
  clientName: z.string().max(64),
  direction: z.enum(SYNC_DIRECTIONS).default('twoWay'),
  conflictPolicy: z.enum(CONFLICT_POLICIES).default('serverWins'),
  /**
   * SQL condition (a WHERE clause without "WHERE") choosing the rows a device gets; empty = all.
   * Variables like {{user.region_id}} or {{device.id}} are bound as parameters.
   */
  filter: z.string().max(10_000).default(''),
  /** Synchronized columns; the primary key columns must be among them. */
  columns: z.array(profileColumnSchema).max(1000),
  /**
   * Values for server columns a device cannot set, used when a device inserts a row: column name →
   * a variable ({{user.id}}) or a literal value. Needed for NOT NULL columns without a default.
   */
  insertDefaults: z.record(z.string(), z.string().max(1000)).default({}),
  /** Missing: as the database's setting. */
  softDelete: tableSoftDeleteSchema.optional(),
});
export type ProfileTable = z.infer<typeof profileTableSchema>;

/** PUT /api/profiles/:id: the profile's draft. Saving never fails on validation issues. */
export const saveProfileSchema = z.object({
  name: z.string().trim().min(1, 'Required').max(100),
  description: z.string().trim().max(1000).default(''),
  tables: z.array(profileTableSchema).max(500),
});
export type SaveProfileInput = z.input<typeof saveProfileSchema>;

/** POST /api/profiles */
export const createProfileSchema = z.object({
  name: z.string().trim().min(1, 'Required').max(100),
  description: z.string().trim().max(1000).default(''),
});
export type CreateProfileInput = z.input<typeof createProfileSchema>;

/** PUT /api/profiles/:id/users: the users who get this profile (others keep theirs). */
export const setProfileUsersSchema = z.object({ userIds: z.array(z.string()).max(10_000) });

/** POST /api/profiles/validate */
export const validateProfileSchema = z.object({ tables: z.array(profileTableSchema).max(500) });

export interface ProfileSummaryDto {
  id: string;
  name: string;
  description: string;
  tableCount: number;
  userCount: number;
  updatedAt: string;
  published: PublishState | null;
}

/** The latest published version of a profile. */
export interface PublishState {
  version: number;
  publishedAt: string;
  /** The draft differs from what was published. */
  draftChanged: boolean;
}

export interface ProfileDto {
  id: string;
  name: string;
  description: string;
  tables: ProfileTable[];
  /** Users this profile is assigned to. */
  userIds: string[];
  createdAt: string;
  updatedAt: string;
  /** Null until the profile is published the first time. */
  published: PublishState | null;
}

/** A problem of a profile; errors will block publishing, warnings do not. */
export interface ProfileIssue {
  severity: 'error' | 'warning';
  /** Stable code; the web UI shows its own text for it (profileIssues.<code>). */
  code: string;
  /** English text, also the fallback. */
  message: string;
  /** Server table name the issue is about. */
  table?: string;
  column?: string;
  /** Values in the text. */
  params?: Record<string, string>;
}

export interface ProfileValidation {
  issues: ProfileIssue[];
  /** False when the target database could not be read: checks against it were skipped. */
  databaseChecked: boolean;
}

/** POST /api/profiles/:id/publish: publishes the saved draft; `dryRun` only reports what would change. */
export const publishProfileSchema = z.object({ dryRun: z.boolean().default(false) });

export interface PublishResult {
  issues: ProfileIssue[];
  /** What devices on the latest version have to change; null when errors stop publishing. */
  changes: SchemaDiff | null;
  /** The draft gives exactly the latest version: nothing to publish. */
  unchanged: boolean;
  /** A new version was created. */
  published: boolean;
  /** The new version, or else the latest one (null: never published). */
  version: number | null;
}

export interface ProfileVersionSummaryDto {
  version: number;
  createdAt: string;
  tableCount: number;
}

/** GET /api/profiles/:id/versions/:version */
export interface ProfileVersionDto extends ProfileVersionSummaryDto {
  schema: PublishedSchema;
  /** What this version changed compared to the one before (for version 1: everything). */
  changes: SchemaDiff;
}

/** POST /api/profiles/preview: the rows a user (and device) would get of a table as edited. */
export const previewTableSchema = z.object({
  table: profileTableSchema,
  userId: z.string().min(1),
  /** Needed when the filter uses {{device.id}}. */
  deviceId: z.string().nullable().default(null),
  limit: z.number().int().min(1).max(200).default(50),
});
export type PreviewTableInput = z.input<typeof previewTableSchema>;

/** A value in the preview; binary values are shown by their size only. */
export type PreviewValue = string | number | boolean | null | { bytes: number };

export interface PreviewResult {
  /** The selected columns that exist in the database. */
  columns: { name: string; clientName: string }[];
  /** At most `limit` rows, ordered by the primary key. */
  rows: PreviewValue[][];
  /** Rows matching the filter. */
  matching: number;
  /** Rows in the table. */
  total: number;
  /** The variables of the filter and the values they got. */
  variables: { name: string; value: VariableValue }[];
}
