// "better-sqlite3" is an alias of better-sqlite3-multiple-ciphers: prebuilt binaries, no install script.
import Database from 'better-sqlite3';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { CordovaSqliteStore, type SqlitePlugin } from '../src';

type Db = InstanceType<typeof Database>;
type Callback = (result?: unknown) => void;
interface Execute {
  sql: string;
  params: (string | number | null)[];
}

let source: string | undefined;

/**
 * cordova-sqlite-storage's own JavaScript (www/SQLitePlugin.js) on a fake native side: SQLite in
 * memory (better-sqlite3), one database per name, answering asynchronously like the real plugin.
 * Integers reach JavaScript as numbers, as they do from the native side (JSON), digits beyond 2^53 lost.
 */
export function fakeSqlitePlugin() {
  source ??= fs.readFileSync(createRequire(import.meta.url).resolve('cordova-sqlite-storage/www/SQLitePlugin.js'), 'utf8');
  const databases = new Map<string, Db>();
  let batches = 0;

  const later = (fn: () => void) => setImmediate(fn);

  function run(db: Db, { sql, params }: Execute) {
    try {
      const stmt = db.prepare(sql);
      if (stmt.reader) {
        const rows = (stmt.safeIntegers(true).all(...params) as Record<string, unknown>[]).map((row) =>
          Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v])),
        );
        return { type: 'success', result: { rows, rowsAffected: 0 } };
      }
      const info = stmt.run(...params);
      return { type: 'success', result: { rows: [], rowsAffected: info.changes, insertId: Number(info.lastInsertRowid) } };
    } catch (err) {
      return { type: 'error', result: { code: 0, message: (err as Error).message } };
    }
  }

  const cordova = {
    exec(success: Callback, error: Callback | null, service: string, action: string, args: Record<string, unknown>[]) {
      if (service !== 'SQLitePlugin') throw new Error(`unknown service ${service}`);
      const arg = args[0]!;
      switch (action) {
        case 'open': {
          const name = arg.name as string;
          if (!databases.has(name)) databases.set(name, new Database(':memory:'));
          return later(() => success());
        }
        case 'close':
          // Data stays, like a file; the plugin closes before it opens.
          return later(() => success());
        case 'delete':
          databases.get(arg.path as string)?.close();
          databases.delete(arg.path as string);
          return later(() => success());
        case 'echoStringValue':
          return later(() => success(arg.value));
        case 'backgroundExecuteSqlBatch': {
          const db = databases.get((arg.dbargs as { dbname: string }).dbname);
          if (!db) return later(() => error?.('INTERNAL ERROR: database not open'));
          batches++;
          const results = (arg.executes as Execute[]).map((e) => run(db, e));
          return later(() => success(results));
        }
        default:
          throw new Error(`unknown action ${action}`);
      }
    },
  };

  // The plugin keeps its state (open databases, transaction queues) per load: a fresh one each time.
  const root: { sqlitePlugin?: SqlitePlugin } = {};
  const window = { setImmediate, setTimeout };
  const quietConsole = { log: () => undefined };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function('window', 'cordova', 'console', source).call(root, window, cordova, quietConsole);

  return {
    sqlitePlugin: root.sqlitePlugin!,
    /** The database behind a name, to look at it with SQL. */
    database: (name: string) => databases.get(name),
    /** Round trips to the native side so far. */
    batches: () => batches,
  };
}

/** A store on a fresh fake plugin (tests). */
export async function fakeCordovaStore(name = 'sync.db') {
  const plugin = fakeSqlitePlugin();
  const store = await CordovaSqliteStore.open({ name }, plugin.sqlitePlugin);
  return { store, plugin, db: plugin.database(name)! };
}
