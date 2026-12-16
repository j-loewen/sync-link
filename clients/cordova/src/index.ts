import { fromWire, toWire } from '@sync-link/core';
import { keyOf, type ClientStore, type OutboxEntry, type StoreTx } from '@sync-link/client-core';
import type { DeviceSchema, LogicalType, PushChange, SchemaColumn, SchemaOp, SchemaTable, WireRow, WireValue } from '@sync-link/protocol';

/** The result of a statement, as cordova-sqlite-storage reports it. */
export interface SqlResultSet {
  rows: { length: number; item(i: number): Record<string, unknown> };
  rowsAffected: number;
  insertId?: number;
}

/** What the store needs of a database of cordova-sqlite-storage (`sqlitePlugin.openDatabase(...)`). */
export interface SqlitePluginDatabase {
  executeSql(sql: string, params: unknown[], ok: (rs: SqlResultSet) => void, err: (e: { message?: string; code?: number }) => void): void;
  close?(ok?: () => void, err?: (e: unknown) => void): void;
}

/** Arguments of `sqlitePlugin.openDatabase`. */
export interface OpenDatabaseOptions {
  name: string;
  location?: string;
  iosDatabaseLocation?: string;
  androidDatabaseProvider?: 'default' | 'system';
}

export interface SqlitePlugin {
  openDatabase(options: OpenDatabaseOptions, ok?: (db: SqlitePluginDatabase) => void, err?: (e: unknown) => void): SqlitePluginDatabase;
}

type SqlValue = string | number | null;

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** One statement on its own (the plugin's executeSql); the store opens and ends transactions itself. */
function execute(db: SqlitePluginDatabase, sql: string, params: SqlValue[] = []): Promise<SqlResultSet> {
  return new Promise((resolve, reject) => {
    db.executeSql(sql, params, resolve, (e) => {
      const err = new Error(e?.message ?? String(e)) as Error & { code?: number };
      if (e?.code !== undefined) err.code = e.code;
      reject(err);
      // A handled error: the plugin does not report it a second time.
      return false;
    });
  });
}

function rowsOf(rs: SqlResultSet): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < rs.rows.length; i++) rows.push(rs.rows.item(i));
  return rows;
}

/**
 * A client store in a SQLite database of the Cordova plugin cordova-sqlite-storage. Like
 * `SqliteStore` (Node), the synchronized tables are ordinary tables with their device names.
 *
 * The plugin commits its own transactions as soon as a callback returns, which does not work with
 * async code; the store runs one statement at a time and opens and ends its transactions itself,
 * one after the other. The app reads with `query()` (and writes its own tables with `execute()`),
 * which wait for a transaction of the store to end; on the same database, it doesn't use
 * `db.transaction()` (a second BEGIN fails while a sync step runs).
 */
export class CordovaSqliteStore implements ClientStore {
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    readonly db: SqlitePluginDatabase,
    private readonly ownsDb: boolean,
  ) {}

  /**
   * Opens the store on a database of the plugin, or opens the database (after `deviceready`):
   * `CordovaSqliteStore.open({ name: 'sync.db', location: 'default' })`.
   */
  static async open(db: SqlitePluginDatabase | OpenDatabaseOptions, plugin?: SqlitePlugin): Promise<CordovaSqliteStore> {
    let store: CordovaSqliteStore;
    if ('executeSql' in db) store = new CordovaSqliteStore(db, false);
    else {
      const sqlite = plugin ?? (globalThis as { sqlitePlugin?: SqlitePlugin }).sqlitePlugin;
      if (!sqlite) throw new Error('cordova-sqlite-storage is not loaded: open the store after deviceready');
      const opened = await new Promise<SqlitePluginDatabase>((resolve, reject) => {
        sqlite.openDatabase({ location: db.iosDatabaseLocation ? undefined : 'default', ...db }, resolve, reject);
      });
      store = new CordovaSqliteStore(opened, true);
    }
    await store.exclusive(async () => {
      for (const sql of [
        'CREATE TABLE IF NOT EXISTS _sl_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
        `CREATE TABLE IF NOT EXISTS _sl_outbox (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          batch_id TEXT,
          tbl TEXT NOT NULL,
          row_id TEXT NOT NULL,
          change TEXT NOT NULL
        )`,
        'CREATE INDEX IF NOT EXISTS _sl_outbox_row ON _sl_outbox (tbl, row_id)',
        'CREATE INDEX IF NOT EXISTS _sl_outbox_batch ON _sl_outbox (batch_id)',
      ])
        await execute(store.db, sql);
    });
    return store;
  }

  /** Runs `fn` when nothing else of the store runs. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  transaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      await execute(this.db, 'BEGIN IMMEDIATE');
      try {
        const result = await fn(new CordovaTx(this.db));
        await execute(this.db, 'COMMIT');
        return result;
      } catch (err) {
        await execute(this.db, 'ROLLBACK').catch(() => undefined);
        throw err;
      }
    });
  }

  /** Rows of a query, e.g. of a synchronized table; waits for a running sync step. */
  query(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
    return this.exclusive(async () => rowsOf(await execute(this.db, sql, params.map(param))));
  }

  /** A statement on the app's own tables (not the synchronized ones: write those through the client). */
  execute(sql: string, params: unknown[] = []): Promise<{ rowsAffected: number; insertId?: number }> {
    return this.exclusive(async () => {
      const rs = await execute(this.db, sql, params.map(param));
      return { rowsAffected: rs.rowsAffected, insertId: rs.insertId };
    });
  }

  /** Closes the database if the store opened it. */
  close(): Promise<void> {
    return this.exclusive(async () => {
      if (!this.ownsDb || !this.db.close) return;
      await new Promise<void>((resolve, reject) => this.db.close!(resolve, reject));
    });
  }
}

/** The plugin turns anything but numbers and strings into text; booleans become 0/1 here, as stored. */
function param(value: unknown): SqlValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' || typeof value === 'string') return value;
  return String(value);
}

/**
 * How a logical type is stored. Every column but the key allows NULL (the client checks `required`).
 * binary is base64 text: the plugin can neither bind nor read BLOBs on every platform.
 */
function sqlType(type: LogicalType): string {
  switch (type.kind) {
    case 'int32':
    case 'int64':
    case 'bool':
      return 'INTEGER';
    case 'float':
      return 'REAL';
    default:
      return 'TEXT';
  }
}

const columnDef = (t: SchemaTable, c: SchemaColumn) => `${q(c.name)} ${sqlType(c.type)}${t.primaryKey.includes(c.name) ? ' NOT NULL' : ''}`;

const createSql = (t: SchemaTable, name = t.name) =>
  `CREATE TABLE ${q(name)} (${[...t.columns.map((c) => columnDef(t, c)), `PRIMARY KEY (${t.primaryKey.map(q).join(', ')})`].join(', ')})`;

/**
 * A wire value as a parameter. Big int64 values go as decimal text, which SQLite stores as an
 * integer in an INTEGER column (and compares as one).
 */
function toSql(type: LogicalType | undefined, value: WireValue): SqlValue {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (!type || type.kind === 'binary') return value;
  const v = fromWire(type, value);
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') return v.toString();
  return v as SqlValue;
}

/**
 * A column in a SELECT. The native side hands integers to JavaScript as numbers, which loses digits
 * beyond 2^53: int64 columns are read as text.
 */
const selectColumn = (c: SchemaColumn) => (c.type.kind === 'int64' ? `CAST(${q(c.name)} AS TEXT) AS ${q(c.name)}` : q(c.name));

class CordovaTx implements StoreTx {
  constructor(private readonly db: SqlitePluginDatabase) {}

  private run(sql: string, params: SqlValue[] = []) {
    return execute(this.db, sql, params);
  }

  private async all(sql: string, params: SqlValue[] = []) {
    return rowsOf(await execute(this.db, sql, params));
  }

  async getMeta<T>(key: string): Promise<T | null> {
    const [row] = await this.all('SELECT value FROM _sl_meta WHERE key = ?', [key]);
    return row ? (JSON.parse(row.value as string) as T) : null;
  }

  async setMeta(key: string, value: unknown): Promise<void> {
    if (value === null || value === undefined) await this.run('DELETE FROM _sl_meta WHERE key = ?', [key]);
    else await this.run('INSERT INTO _sl_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [key, JSON.stringify(value)]);
  }

  async applyOp(op: SchemaOp, before: DeviceSchema, after: DeviceSchema): Promise<void> {
    const table = (s: DeviceSchema, name: string) => s.tables.find((t) => t.name === name);
    switch (op.op) {
      case 'createTable':
        await this.run(createSql(op.table));
        break;
      case 'dropTable':
        await this.run(`DROP TABLE IF EXISTS ${q(op.table)}`);
        break;
      case 'renameTable':
        await this.run(`ALTER TABLE ${q(op.table)} RENAME TO ${q(op.to)}`);
        break;
      case 'addColumn':
        await this.run(`ALTER TABLE ${q(op.table)} ADD COLUMN ${columnDef(table(after, op.table)!, op.column)}`);
        break;
      case 'dropColumn':
        await this.run(`ALTER TABLE ${q(op.table)} DROP COLUMN ${q(op.column)}`);
        break;
      case 'renameColumn':
        await this.run(`ALTER TABLE ${q(op.table)} RENAME COLUMN ${q(op.column)} TO ${q(op.to)}`);
        break;
      case 'alterColumn': {
        const old = table(before, op.table)?.columns.find((c) => c.name === op.column.name);
        // Nullability and direction are the client's business; only another storage type needs a new table.
        if (old && sqlType(old.type) !== sqlType(op.column.type)) await this.rebuild(table(after, op.table)!);
        break;
      }
      case 'alterTable':
        break;
      default:
        throw new Error(`Unknown schema operation ${(op as { op: string }).op}`);
    }
  }

  /** SQLite cannot change a column's type: a new table with the rows copied. */
  private async rebuild(t: SchemaTable) {
    const temp = '_sl_rebuild';
    const columns = t.columns.map((c) => q(c.name)).join(', ');
    await this.run(`DROP TABLE IF EXISTS ${q(temp)}`);
    await this.run(createSql(t, temp));
    await this.run(`INSERT INTO ${q(temp)} (${columns}) SELECT ${columns} FROM ${q(t.name)}`);
    await this.run(`DROP TABLE ${q(t.name)}`);
    await this.run(`ALTER TABLE ${q(temp)} RENAME TO ${q(t.name)}`);
  }

  async dropTables(tables: SchemaTable[]): Promise<void> {
    for (const t of tables) await this.run(`DROP TABLE IF EXISTS ${q(t.name)}`);
  }

  private where(t: SchemaTable, key: WireRow): { sql: string; params: SqlValue[] } {
    return {
      sql: t.primaryKey.map((k) => `${q(k)} = ?`).join(' AND '),
      params: t.primaryKey.map((k) => toSql(t.columns.find((c) => c.name === k)?.type, key[k] ?? null)),
    };
  }

  private toWireRow(t: SchemaTable, raw: Record<string, unknown>): WireRow {
    const row: WireRow = {};
    for (const c of t.columns) row[c.name] = toWire(c.type, raw[c.name]);
    return row;
  }

  private columns(t: SchemaTable, names?: string[]) {
    return t.columns.filter((c) => !names || names.includes(c.name)).map(selectColumn).join(', ');
  }

  async getRow(t: SchemaTable, key: WireRow): Promise<WireRow | null> {
    const w = this.where(t, key);
    const [raw] = await this.all(`SELECT ${this.columns(t)} FROM ${q(t.name)} WHERE ${w.sql}`, w.params);
    return raw ? this.toWireRow(t, raw) : null;
  }

  async putRow(t: SchemaTable, row: WireRow): Promise<void> {
    const columns = t.columns.filter((c) => c.name in row);
    const values = columns.map((c) => toSql(c.type, row[c.name] ?? null));
    const set = columns.filter((c) => !t.primaryKey.includes(c.name)).map((c) => `${q(c.name)} = excluded.${q(c.name)}`);
    await this.run(
      `INSERT INTO ${q(t.name)} (${columns.map((c) => q(c.name)).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
       ON CONFLICT (${t.primaryKey.map(q).join(', ')}) DO ${set.length > 0 ? `UPDATE SET ${set.join(', ')}` : 'NOTHING'}`,
      values,
    );
  }

  async deleteRow(t: SchemaTable, key: WireRow): Promise<void> {
    const w = this.where(t, key);
    await this.run(`DELETE FROM ${q(t.name)} WHERE ${w.sql}`, w.params);
  }

  async keys(t: SchemaTable): Promise<WireRow[]> {
    const raws = await this.all(`SELECT ${this.columns(t, t.primaryKey)} FROM ${q(t.name)}`);
    return raws.map((raw) => keyOf(t, this.toWireRow(t, raw)));
  }

  async rows(t: SchemaTable): Promise<WireRow[]> {
    const raws = await this.all(`SELECT ${this.columns(t)} FROM ${q(t.name)} ORDER BY ${t.primaryKey.map(q).join(', ')}`);
    return raws.map((raw) => this.toWireRow(t, raw));
  }

  async changeKey(t: SchemaTable, from: WireRow, to: WireRow): Promise<void> {
    const w = this.where(t, from);
    const set = this.where(t, to);
    await this.run(`UPDATE ${q(t.name)} SET ${set.sql.replace(/ AND /g, ', ')} WHERE ${w.sql}`, [...set.params, ...w.params]);
  }

  async replaceValue(t: SchemaTable, column: string, from: WireValue, to: WireValue): Promise<void> {
    const type = t.columns.find((c) => c.name === column)?.type;
    await this.run(`UPDATE ${q(t.name)} SET ${q(column)} = ? WHERE ${q(column)} = ?`, [toSql(type, to), toSql(type, from)]);
  }

  async addOutbox(table: string, id: string, change: PushChange): Promise<void> {
    await this.run('INSERT INTO _sl_outbox (tbl, row_id, change) VALUES (?, ?, ?)', [table, id, JSON.stringify(change)]);
  }

  async outbox(f: { table?: string; rowId?: string; batchId?: string; unsent?: boolean; limit?: number }): Promise<OutboxEntry[]> {
    const where: string[] = [];
    const params: string[] = [];
    const add = (sql: string, value?: string) => {
      where.push(sql);
      if (value !== undefined) params.push(value);
    };
    if (f.table !== undefined) add('tbl = ?', f.table);
    if (f.rowId !== undefined) add('row_id = ?', f.rowId);
    if (f.batchId !== undefined) add('batch_id = ?', f.batchId);
    if (f.unsent) add('batch_id IS NULL');
    const sql = `SELECT seq, batch_id, tbl, row_id, change FROM _sl_outbox${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY seq${f.limit !== undefined ? ` LIMIT ${Number(f.limit)}` : ''}`;
    const rows = (await this.all(sql, params)) as { seq: number; batch_id: string | null; tbl: string; row_id: string; change: string }[];
    return rows.map((r) => ({ seq: r.seq, batchId: r.batch_id, table: r.tbl, rowId: r.row_id, change: JSON.parse(r.change) as PushChange }));
  }

  async updateOutbox(seq: number, id: string, change: PushChange): Promise<void> {
    await this.run('UPDATE _sl_outbox SET row_id = ?, change = ? WHERE seq = ?', [id, JSON.stringify(change), seq]);
  }

  async deleteOutbox(seqs: number[]): Promise<void> {
    // A few hundred per statement: one round trip to the native side each.
    for (let i = 0; i < seqs.length; i += 500) {
      const part = seqs.slice(i, i + 500);
      await this.run(`DELETE FROM _sl_outbox WHERE seq IN (${part.map(() => '?').join(', ')})`, part);
    }
  }

  async assignBatch(batchId: string, limit: number): Promise<number> {
    const rs = await this.run('UPDATE _sl_outbox SET batch_id = ? WHERE seq IN (SELECT seq FROM _sl_outbox WHERE batch_id IS NULL ORDER BY seq LIMIT ?)', [
      batchId,
      limit,
    ]);
    return rs.rowsAffected;
  }

  async outboxCount(): Promise<number> {
    const [row] = await this.all('SELECT COUNT(*) AS n FROM _sl_outbox');
    return Number(row?.n ?? 0);
  }
}
