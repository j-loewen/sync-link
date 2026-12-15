import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import type { ProfileTable, PublishedSchema } from '@sync-link/protocol';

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
    passwordHash: text('password_hash').notNull(),
    /** Disabled users' devices can neither sign in nor sync. */
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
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
  },
  (t) => [
    uniqueIndex('devices_user_client_uq').on(t.userId, t.clientId),
    uniqueIndex('devices_token_uq').on(t.tokenHash),
  ],
);
export type DeviceRow = typeof devices.$inferSelect;
