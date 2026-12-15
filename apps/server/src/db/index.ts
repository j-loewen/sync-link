import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// "better-sqlite3" is installed as an alias of better-sqlite3-multiple-ciphers (see package.json):
// the same library, but it ships prebuilt binaries, so no install script or C++ toolchain is needed.
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from './schema';

export type Db = BetterSQLite3Database<typeof schema> & { $client: Database.Database };

const here = path.dirname(fileURLToPath(import.meta.url));

/** Migrations sit next to the bundle (dist/drizzle) or at the package root in dev (src/db -> ../../drizzle). */
function migrationsFolder(): string {
  const candidates = [path.join(here, 'drizzle'), path.resolve(here, '../../drizzle')];
  const found = candidates.find((dir) => fs.existsSync(path.join(dir, 'meta', '_journal.json')));
  if (!found) throw new Error(`Migrations folder not found (looked in ${candidates.join(', ')})`);
  return found;
}

/** Opens (or creates) the configuration database and brings its schema up to date. */
export function openConfigDb(dbPath: string): Db {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const sqlite = new Database(dbPath);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('synchronous = NORMAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: migrationsFolder() });
  return db;
}

export { schema };
