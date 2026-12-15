import { sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * The server's own configuration database (config.db). The business data lives in the target
 * database (DB_TYPE, DB_HOST, ...); nothing of it is stored here.
 */

/** Small server-wide values, e.g. the instance id. */
export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});
