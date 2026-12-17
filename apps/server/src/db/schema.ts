import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { SYNC_LOG_KINDS, type LogicalType, type ProfileTable, type PublishedSchema, type SyncLogDetails, type WireValue } from '@sync-link/protocol';

/**
 * The server's own configuration database (config.db). The business data lives in the target
 * database (DB_TYPE, DB_HOST, ...); nothing of it is stored here.
 */

const now = sql`(cast(unixepoch('subsec') * 1000 as integer))`;

/** Small server-wide values, e.g. the instance id. */
export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

/**
 * Accounts of the admin web UI. The first one is created on the setup page; there is no public
 * sign-up after that. Not to be confused with sync users (the people whose devices sync).
 */
export const admins = sqliteTable(
  'admins',
  {
    id: text('id').primaryKey(),
    username: text('username').notNull(),
    passwordHash: text('password_hash').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(now),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().default(now),
  },
  (t) => [uniqueIndex('admins_username_lower_uq').on(sql`lower(${t.username})`)],
);
export type AdminRow = typeof admins.$inferSelect;

/** Admin web UI sessions (cookie). */
export const adminSessions = sqliteTable(
  'admin_sessions',
  {
    /** SHA-256 of the cookie token; the raw token is never stored. */
    id: text('id').primaryKey(),
    adminId: text('admin_id')
      .notNull()
      .references(() => admins.id, { onDelete: 'cascade' }),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(now),
    userAgent: text('user_agent'),
  },
  (t) => [index('admin_sessions_admin_idx').on(t.adminId)],
);
export type AdminSessionRow = typeof adminSessions.$inferSelect;

/**
 * Variables every sync user has a value for (region, technician id, ...). Row filters use them as
 * {{user.<name>}}; their values are bound as parameters, never pasted into SQL.
 */
export const userVariables = sqliteTable('user_variables', {
  name: text('name').primaryKey(),
  type: text('type').$type<'string' | 'number' | 'boolean'>().notNull(),
  description: text('description').notNull().default(''),
  position: integer('position').notNull().default(0),
});
export type UserVariableRow = typeof userVariables.$inferSelect;

/** Sync profiles: what a user's devices get. `draft` is edited in the web UI; versions are published from it. */
export const profiles = sqliteTable(
  'profiles',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    draft: text('draft', { mode: 'json' }).$type<ProfileTable[]>().notNull().default([]),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(now),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().default(now),
  },
  (t) => [uniqueIndex('profiles_name_lower_uq').on(sql`lower(${t.name})`)],
);
export type ProfileRow = typeof profiles.$inferSelect;

/**
 * Published versions of a profile, numbered 1, 2, ... per profile. Never changed: devices move
 * from the version they have to the latest one by the operations between the two.
 */
export const profileVersions = sqliteTable(
  'profile_versions',
  {
    id: text('id').primaryKey(),
    profileId: text('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    /** The draft it was published from (to compare with and to restore). */
    draft: text('draft', { mode: 'json' }).$type<ProfileTable[]>().notNull(),
    /** What devices get, with logical types as the database had them when publishing. */
    schema: text('schema', { mode: 'json' }).$type<PublishedSchema>().notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(now),
  },
  (t) => [uniqueIndex('profile_versions_profile_version_uq').on(t.profileId, t.version)],
);
export type ProfileVersionRow = typeof profileVersions.$inferSelect;

/** The people whose devices synchronize. They never sign in to the web UI. */
export const syncUsers = sqliteTable(
  'sync_users',
  {
    id: text('id').primaryKey(),
    username: text('username').notNull(),
    displayName: text('display_name').notNull().default(''),
    /**
     * argon2id for local users; for external users the hash from the user source (bcrypt, argon2,
     * sha256: see auth/password-hashes.ts).
     */
    passwordHash: text('password_hash').notNull(),
    /** Disabled users' devices can neither sign in nor sync. */
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    /** local: managed in the web UI; external: imported from the user source query (read-only but the profile). */
    source: text('source', { enum: ['local', 'external'] }).notNull().default('local'),
    /** External users the source no longer returns: disabled since then (they come back if it returns them again). */
    missingSince: integer('missing_since', { mode: 'timestamp_ms' }),
    /** Values of the user variables, by name. */
    variables: text('variables', { mode: 'json' }).$type<Record<string, string | number | boolean | null>>().notNull().default({}),
    /** What the user's devices get; none = they can sign in but not sync. */
    profileId: text('profile_id').references(() => profiles.id, { onDelete: 'set null' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(now),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().default(now),
  },
  (t) => [uniqueIndex('sync_users_username_lower_uq').on(sql`lower(${t.username})`)],
);
export type SyncUserRow = typeof syncUsers.$inferSelect;

/** A user's device (app installation), created when it signs in on the sync port. */
export const devices = sqliteTable(
  'devices',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => syncUsers.id, { onDelete: 'cascade' }),
    /** The installation's own id, chosen by the client library; unique per user. */
    clientId: text('client_id').notNull(),
    name: text('name').notNull(),
    platform: text('platform').notNull().default(''),
    clientVersion: text('client_version').notNull().default(''),
    /** SHA-256 of the device token; the raw token is never stored. */
    tokenHash: text('token_hash').notNull(),
    /** Blocked devices are refused, also when they sign in again. */
    blocked: integer('blocked', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(now),
    lastSeenAt: integer('last_seen_at', { mode: 'timestamp_ms' }),
    lastIp: text('last_ip'),
    /** Profile and version the device was last moved to (handshake); for display only. */
    syncedProfileId: text('synced_profile_id'),
    syncedVersion: integer('synced_version'),
    /** Last handshake or pull. */
    lastSyncAt: integer('last_sync_at', { mode: 'timestamp_ms' }),
    /**
     * Change counter the device has pulled up to (handshake, last pull page). Pruning keeps the
     * recorded deletes devices still need; for that only, correctness never depends on it.
     */
    syncCursor: integer('sync_cursor'),
  },
  (t) => [
    uniqueIndex('devices_user_client_uq').on(t.userId, t.clientId),
    uniqueIndex('devices_token_uq').on(t.tokenHash),
  ],
);
export type DeviceRow = typeof devices.$inferSelect;

/**
 * What devices did (docs/administration.md, "Sync log"): sign-ins, handshakes, pushes, pulls with
 * changes, finished snapshots and every failed request. Kept SYNC_LOG_DAYS days. Device and user
 * are copied, not referenced: entries stay when they are deleted.
 */
export const syncLog = sqliteTable(
  'sync_log',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    at: integer('at', { mode: 'timestamp_ms' }).notNull().default(now),
    kind: text('kind', { enum: SYNC_LOG_KINDS }).notNull(),
    ok: integer('ok', { mode: 'boolean' }).notNull(),
    status: integer('status').notNull(),
    code: text('code'),
    message: text('message'),
    deviceId: text('device_id'),
    deviceName: text('device_name').notNull().default(''),
    userId: text('user_id'),
    username: text('username').notNull().default(''),
    ip: text('ip').notNull().default(''),
    durationMs: integer('duration_ms').notNull(),
    details: text('details', { mode: 'json' }).$type<SyncLogDetails>(),
  },
  (t) => [index('sync_log_at_idx').on(t.at), index('sync_log_device_idx').on(t.deviceId, t.id), index('sync_log_user_idx').on(t.userId, t.id)],
);
export type SyncLogRow = typeof syncLog.$inferSelect;

/** A device value and its column type, as conflicts keep them. */
export interface TypedWireValue {
  column: string;
  type: LogicalType;
  value: WireValue;
}

/**
 * Conflicts left to the admin (policy "Decide manually"). The row keeps the server's value until
 * then; the device's value is kept here. Queued after the batch is committed: `origin` makes it
 * once only, also when the device retries the batch.
 */
export const conflicts = sqliteTable(
  'conflicts',
  {
    id: text('id').primaryKey(),
    /** "<device id>/<batch id>/<change index>/<server column>" */
    origin: text('origin').notNull(),
    deviceId: text('device_id').references(() => devices.id, { onDelete: 'set null' }),
    userId: text('user_id').references(() => syncUsers.id, { onDelete: 'set null' }),
    /** `update`: both changed a column; `delete`: the device deleted a row the server changed. */
    kind: text('kind', { enum: ['update', 'delete'] }).notNull(),
    tableSchema: text('table_schema'),
    tableName: text('table_name').notNull(),
    /** The table's name on devices, for display. */
    deviceTable: text('device_table').notNull(),
    /** Key columns (server names) with their values. */
    key: text('key', { mode: 'json' }).$type<TypedWireValue[]>().notNull(),
    /** Server column and type; for `delete` the column that marks the row as deleted (`deviceValue` in it), null: the row is removed. */
    column: text('column', { mode: 'json' }).$type<{ name: string; type: LogicalType } | null>(),
    baseValue: text('base_value', { mode: 'json' }).$type<WireValue>(),
    serverValue: text('server_value', { mode: 'json' }).$type<WireValue>(),
    deviceValue: text('device_value', { mode: 'json' }).$type<WireValue>(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(now),
    resolvedAt: integer('resolved_at', { mode: 'timestamp_ms' }),
    resolution: text('resolution', { enum: ['server', 'device'] }),
  },
  (t) => [uniqueIndex('conflicts_origin_uq').on(t.origin), index('conflicts_open_idx').on(t.resolvedAt, t.createdAt)],
);
export type ConflictRow = typeof conflicts.$inferSelect;
