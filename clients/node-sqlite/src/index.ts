// "better-sqlite3" is an alias of better-sqlite3-multiple-ciphers: prebuilt binaries, no install script.
import Database from 'better-sqlite3';
import { fromWire, toWire } from '@sync-link/core';
import type { ClientStore, OutboxEntry, StoreTx } from '@sync-link/client-core';
import { keyOf } from '@sync-link/client-core';
import type { DeviceSchema, LogicalType, PushChange, SchemaColumn, SchemaOp, SchemaTable, WireRow, WireValue } from '@sync-link/protocol';

type Db = InstanceType<typeof Database>;
type SqlValue = string | number | bigint | Uint8Array | null;

/**
 * A client store in a SQLite file (Node, Electron, ...). The synchronized tables are ordinary
 * tables with their device names, so the app can read them with SQL (`store.db`); it writes
 * through the client (`insert`, `update`, `delete`), which keeps the outbox. sync-link's own
 * tables start with `_sl_`.
 */
export class SqliteStore implements ClientStore {
  readonly db: Db;

  constructor(file: string | Db) {
    this.db = typeof file === 'string' ? new Database(file) : file;
    if (typeof file === 'string' && file !== ':memory:') this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS _sl_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS _sl_outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        batch_id TEXT,
        tbl TEXT NOT NULL,
        row_id TEXT NOT NULL,
        change TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS _sl_outbox_row ON _sl_outbox (tbl, row_id);
      CREATE INDEX IF NOT EXISTS _sl_outbox_batch ON _sl_outbox (batch_id);
    `);
  }

  async transaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = await fn(new SqliteTx(this.db));
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      if (this.db.inTransaction) this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async close(): Promise<void> {
    if (this.db.open) this.db.close();
  }
}

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** How a logical type is stored. Every column but the key allows NULL (the client checks `required`). */
function sqlType(type: LogicalType): string {
  switch (type.kind) {
    case 'int32':
    case 'int64':
    case 'bool':
      return 'INTEGER';
    case 'float':
      return 'REAL';
    case 'binary':
      return 'BLOB';
    default:
      return 'TEXT';
  }
}

const columnDef = (t: SchemaTable, c: SchemaColumn) => `${q(c.name)} ${sqlType(c.type)}${t.primaryKey.includes(c.name) ? ' NOT NULL' : ''}`;

const createSql = (t: SchemaTable, name = t.name) =>
  `CREATE TABLE ${q(name)} (${[...t.columns.map((c) => columnDef(t, c)), `PRIMARY KEY (${t.primaryKey.map(q).join(', ')})`].join(', ')})`;

function toSql(type: LogicalType | undefined, value: WireValue): SqlValue {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (!type) return value;
  const v = fromWire(type, value);
  return typeof v === 'boolean' ? (v ? 1 : 0) : v;
}

class SqliteTx implements StoreTx {
  constructor(private readonly db: Db) {}

  async getMeta<T>(key: string): Promise<T | null> {
    const row = this.db.prepare('SELECT value FROM _sl_meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : null;
  }

  async setMeta(key: string, value: unknown): Promise<void> {
    if (value === null || value === undefined) this.db.prepare('DELETE FROM _sl_meta WHERE key = ?').run(key);
    else this.db.prepare('INSERT INTO _sl_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
  }

  async applyOp(op: SchemaOp, before: DeviceSchema, after: DeviceSchema): Promise<void> {
    const table = (s: DeviceSchema, name: string) => s.tables.find((t) => t.name === name);
    switch (op.op) {
      case 'createTable':
        this.db.exec(createSql(op.table));
        break;
      case 'dropTable':
        this.db.exec(`DROP TABLE IF EXISTS ${q(op.table)}`);
        break;
      case 'renameTable':
        this.db.exec(`ALTER TABLE ${q(op.table)} RENAME TO ${q(op.to)}`);
        break;
      case 'addColumn':
        this.db.exec(`ALTER TABLE ${q(op.table)} ADD COLUMN ${columnDef(table(after, op.table)!, op.column)}`);
        break;
      case 'dropColumn':
        this.db.exec(`ALTER TABLE ${q(op.table)} DROP COLUMN ${q(op.column)}`);
        break;
      case 'renameColumn':
        this.db.exec(`ALTER TABLE ${q(op.table)} RENAME COLUMN ${q(op.column)} TO ${q(op.to)}`);
        break;
      case 'alterColumn': {
        const old = table(before, op.table)?.columns.find((c) => c.name === op.column.name);
        // Nullability and direction are the client's business; only another storage type needs a new table.
        if (old && sqlType(old.type) !== sqlType(op.column.type)) this.rebuild(table(after, op.table)!);
        break;
      }
      case 'alterTable':
        break;
      default:
        throw new Error(`Unknown schema operation ${(op as { op: string }).op}`);
    }
  }

  /** SQLite cannot change a column's type: a new table with the rows copied. */
  private rebuild(t: SchemaTable) {
    const temp = '_sl_rebuild';
    const columns = t.columns.map((c) => q(c.name)).join(', ');
    this.db.exec(`DROP TABLE IF EXISTS ${q(temp)}`);
    this.db.exec(createSql(t, temp));
    this.db.exec(`INSERT INTO ${q(temp)} (${columns}) SELECT ${columns} FROM ${q(t.name)}`);
    this.db.exec(`DROP TABLE ${q(t.name)}`);
    this.db.exec(`ALTER TABLE ${q(temp)} RENAME TO ${q(t.name)}`);
  }

  async dropTables(tables: SchemaTable[]): Promise<void> {
    for (const t of tables) this.db.exec(`DROP TABLE IF EXISTS ${q(t.name)}`);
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

  private select(_t: SchemaTable, sql: string, params: SqlValue[]): Record<string, unknown>[] {
    return this.db.prepare(sql).safeIntegers(true).all(...params) as Record<string, unknown>[];
  }

  async getRow(t: SchemaTable, key: WireRow): Promise<WireRow | null> {
    const w = this.where(t, key);
    const [raw] = this.select(t, `SELECT * FROM ${q(t.name)} WHERE ${w.sql}`, w.params);
    return raw ? this.toWireRow(t, raw) : null;
  }

  async putRow(t: SchemaTable, row: WireRow): Promise<void> {
    const columns = t.columns.filter((c) => c.name in row);
    const values = columns.map((c) => toSql(c.type, row[c.name] ?? null));
    const set = columns.filter((c) => !t.primaryKey.includes(c.name)).map((c) => `${q(c.name)} = excluded.${q(c.name)}`);
    this.db
      .prepare(
        `INSERT INTO ${q(t.name)} (${columns.map((c) => q(c.name)).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
         ON CONFLICT (${t.primaryKey.map(q).join(', ')}) DO ${set.length > 0 ? `UPDATE SET ${set.join(', ')}` : 'NOTHING'}`,
      )
      .run(...values);
  }

  async deleteRow(t: SchemaTable, key: WireRow): Promise<void> {
    const w = this.where(t, key);
    this.db.prepare(`DELETE FROM ${q(t.name)} WHERE ${w.sql}`).run(...w.params);
  }

  async keys(t: SchemaTable): Promise<WireRow[]> {
    return this.select(t, `SELECT ${t.primaryKey.map(q).join(', ')} FROM ${q(t.name)}`, []).map((raw) => keyOf(t, this.toWireRow(t, raw)));
  }

  async rows(t: SchemaTable): Promise<WireRow[]> {
    return this.select(t, `SELECT * FROM ${q(t.name)} ORDER BY ${t.primaryKey.map(q).join(', ')}`, []).map((raw) => this.toWireRow(t, raw));
  }

  async changeKey(t: SchemaTable, from: WireRow, to: WireRow): Promise<void> {
    const w = this.where(t, from);
    const set = this.where(t, to);
    this.db.prepare(`UPDATE ${q(t.name)} SET ${set.sql.replace(/ AND /g, ', ')} WHERE ${w.sql}`).run(...set.params, ...w.params);
  }

  async replaceValue(t: SchemaTable, column: string, from: WireValue, to: WireValue): Promise<void> {
    const type = t.columns.find((c) => c.name === column)?.type;
    this.db.prepare(`UPDATE ${q(t.name)} SET ${q(column)} = ? WHERE ${q(column)} = ?`).run(toSql(type, to), toSql(type, from));
  }

  async addOutbox(table: string, id: string, change: PushChange): Promise<void> {
    this.db.prepare('INSERT INTO _sl_outbox (tbl, row_id, change) VALUES (?, ?, ?)').run(table, id, JSON.stringify(change));
  }

  async outbox(f: { table?: string; rowId?: string; batchId?: string; unsent?: boolean; limit?: number }): Promise<OutboxEntry[]> {
    const where: string[] = [];
    const params: (string | number)[] = [];
    const add = (sql: string, value?: string) => {
      where.push(sql);
      if (value !== undefined) params.push(value);
    };
    if (f.table !== undefined) add('tbl = ?', f.table);
    if (f.rowId !== undefined) add('row_id = ?', f.rowId);
    if (f.batchId !== undefined) add('batch_id = ?', f.batchId);
    if (f.unsent) add('batch_id IS NULL');
    const sql = `SELECT seq, batch_id, tbl, row_id, change FROM _sl_outbox${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY seq${f.limit !== undefined ? ` LIMIT ${Number(f.limit)}` : ''}`;
    const rows = this.db.prepare(sql).all(...params) as { seq: number; batch_id: string | null; tbl: string; row_id: string; change: string }[];
    return rows.map((r) => ({ seq: r.seq, batchId: r.batch_id, table: r.tbl, rowId: r.row_id, change: JSON.parse(r.change) as PushChange }));
  }

  async updateOutbox(seq: number, id: string, change: PushChange): Promise<void> {
    this.db.prepare('UPDATE _sl_outbox SET row_id = ?, change = ? WHERE seq = ?').run(id, JSON.stringify(change), seq);
  }

  async deleteOutbox(seqs: number[]): Promise<void> {
    const del = this.db.prepare('DELETE FROM _sl_outbox WHERE seq = ?');
    for (const seq of seqs) del.run(seq);
  }

  async assignBatch(batchId: string, limit: number): Promise<number> {
    return this.db
      .prepare('UPDATE _sl_outbox SET batch_id = ? WHERE seq IN (SELECT seq FROM _sl_outbox WHERE batch_id IS NULL ORDER BY seq LIMIT ?)')
      .run(batchId, limit).changes;
  }

  async outboxCount(): Promise<number> {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM _sl_outbox').get() as { n: number }).n;
  }
}

