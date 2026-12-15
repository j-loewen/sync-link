import { z } from 'zod';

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
