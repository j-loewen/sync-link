import { z } from 'zod';

/**
 * Admin API: the external user source. A read-only query on the target database returns the sync
 * users of another application; sync-link imports them as external users and refreshes them.
 * See docs/administration.md ("User source").
 */

/** Columns the query may return (by name, case ignored); any other column named like a user variable fills it. */
export const USER_SOURCE_COLUMNS = {
  username: 'username',
  passwordHash: 'password_hash',
  displayName: 'display_name',
  enabled: 'enabled',
  passwordSalt: 'password_salt',
} as const;
export type UserSourceField = keyof typeof USER_SOURCE_COLUMNS;

/** At most this many users; a query that returns more is refused (nothing changes). */
export const MAX_SOURCE_USERS = 50_000;

export const userSourceConfigSchema = z
  .object({
    enabled: z.boolean(),
    query: z.string().trim().max(20_000),
    refreshMinutes: z.number().int().min(1).max(1440),
    /** The profile new external users get; null: none (assign it on the Users page). */
    defaultProfileId: z.string().nullable(),
  })
  .refine((c) => !c.enabled || c.query !== '', { message: 'Required', path: ['query'] });
export type UserSourceConfig = z.infer<typeof userSourceConfigSchema>;

export const testUserSourceSchema = z.object({ query: z.string().trim().min(1, 'Required').max(20_000) });

export interface UserSourceColumn {
  name: string;
  /** What sync-link does with it; null: ignored (neither a known column nor a user variable). */
  field: UserSourceField | null;
  /** The user variable it fills. */
  variable: string | null;
}

export const USER_SOURCE_ISSUES = [
  /** A required column (username, password_hash) is missing: nothing is imported. */
  'missing_column',
  /** More rows than MAX_SOURCE_USERS: nothing is imported. */
  'too_many_rows',
  /** No rows while external users exist: nothing is changed (a failing table must not disable everyone). */
  'no_rows',
  /** Rows that are skipped: */
  'invalid_username',
  'duplicate_username',
  /** A local user has the username. */
  'local_username',
  /** Empty, or not bcrypt, argon2 or sha256. */
  'unknown_hash',
  /** Values that are left unset: */
  'variable_value',
  'enabled_value',
] as const;
export type UserSourceIssueCode = (typeof USER_SOURCE_ISSUES)[number];

export interface UserSourceIssue {
  code: UserSourceIssueCode;
  /** English, for logs; the web UI builds its own text from code, count, example and column. */
  message: string;
  /** Rows affected. */
  count: number;
  /** One affected username (or value). */
  example: string | null;
  column: string | null;
}

export type PasswordHashKind = 'bcrypt' | 'argon2' | 'sha256';

export interface UserSourceTestUser {
  username: string;
  displayName: string;
  enabled: boolean;
  hash: PasswordHashKind;
  variables: Record<string, string | number | boolean>;
}

/** POST /api/user-source/test: what the query returns, without importing anything. */
export interface UserSourceTest {
  columns: UserSourceColumn[];
  /** Users that would be imported. */
  userCount: number;
  /** The first ones (never with their password hashes). */
  users: UserSourceTestUser[];
  issues: UserSourceIssue[];
  /** An issue that stops the import. */
  fatal: boolean;
}

export interface UserSourceRefresh {
  at: string;
  /** False: nothing was changed (see error). */
  ok: boolean;
  error: string | null;
  /** Error code: db_unavailable, query_invalid, missing_column, too_many_rows, no_rows, ... */
  errorCode: string | null;
  added: number;
  updated: number;
  /** Not returned any more (or the source was turned off): disabled. */
  disabled: number;
  unchanged: number;
  skipped: number;
  issues: UserSourceIssue[];
}

export interface UserSourceDto {
  config: UserSourceConfig;
  lastRefresh: UserSourceRefresh | null;
  externalUsers: number;
}
