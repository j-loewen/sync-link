import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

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
