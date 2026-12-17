import type Database from 'better-sqlite3';
import type { LogicalType, WireValue } from '@sync-link/protocol';
import { DialectError, type CurrentRow, type RowKey, type SqlFilter, type SqlValue, type TableRef, type TypedValue, type WriteSession } from '../types';
import { exists, names } from './tracking';

/**
 * Write sessions on SQLite: one IMMEDIATE transaction (the write lock from the start, so a batch
 * never fails half-way on another application's lock), a savepoint per change. The caller holds
 * the adapter's lock for the whole session: the connection is not shared meanwhile.
 */

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const tableName = (t: TableRef) => (t.schema ? `${quote(t.schema)}.${quote(t.name)}` : quote(t.name));
/** The filter in parentheses; on lines of its own, so a trailing -- comment cannot swallow the parenthesis. */
export const condition = (f: SqlFilter) => {
  const filter = `(\n${f.sql.join('?')}\n)`;
  if (!f.without) return filter;
  const column = quote(f.without.column);
  return `(${filter} AND (${column} IS NULL OR ${column} <> ?))`;
};
/** The values of a filter, in the order of its placeholders. */
export const filterValues = (f: SqlFilter): SqlValue[] => (f.without ? [...f.params, f.without.value] : f.params);
const keyWhere = (key: RowKey) => key.columns.map((c) => `${quote(c)} IS ?`).join(' AND ');

/** A device's value as SQLite stores it. Datetimes in SQLite's own format ("YYYY-MM-DD HH:MM:SS"). */
export function toSqlite(type: LogicalType, v: WireValue): unknown {
  if (v === null) return null;
  switch (type.kind) {
    case 'int32':
    case 'int64':
      return typeof v === 'string' && /^-?\d+$/.test(v) ? BigInt(v) : v;
    case 'bool':
      return typeof v === 'boolean' ? (v ? 1 : 0) : v;
    case 'binary':
      return typeof v === 'string' ? Buffer.from(v, 'base64') : v;
    case 'datetime':
      return typeof v === 'string' ? v.replace(/^(\d{4}-\d\d-\d\d)T/, '$1 ') : v;
    default:
      return v;
  }
}

/** The ways a key value may be stored: guids in either case, datetimes with T or a space. */
function candidates({ type, value }: TypedValue): unknown[] {
  const stored = toSqlite(type, value);
  if (typeof value !== 'string') return [stored];
  if (type.kind === 'guid') return [...new Set([value, value.toLowerCase(), value.toUpperCase()])];
  if (type.kind === 'datetime') return [...new Set([stored, value])];
  return [stored];
}

const bindable = (v: unknown) => (typeof v === 'boolean' ? (v ? 1 : 0) : v instanceof Uint8Array && !Buffer.isBuffer(v) ? Buffer.from(v) : v);

const ensureObjects = (db: Database.Database) => {
  db.exec(
    `CREATE TABLE IF NOT EXISTS "_sl_batches" ("device" TEXT NOT NULL, "batch_id" TEXT NOT NULL, "result" TEXT NOT NULL, ` +
      `"applied_at" TEXT NOT NULL, PRIMARY KEY ("device", "batch_id"))`,
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS "_sl_keys" ("device" TEXT NOT NULL, "table_name" TEXT NOT NULL, "temporary" TEXT NOT NULL, ` +
      `"key" TEXT NOT NULL, "created_at" TEXT NOT NULL, PRIMARY KEY ("device", "table_name", "temporary"))`,
  );
};

const now = () => new Date().toISOString();

/** Errors of one change that are the change's fault: the database refused it. */
function refused(err: unknown): boolean {
  if (err instanceof RangeError || err instanceof TypeError) return true;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && (code.startsWith('SQLITE_CONSTRAINT') || code === 'SQLITE_MISMATCH' || code === 'SQLITE_TOOBIG');
}

export async function runSession<T>(
  db: Database.Database,
  origin: string | null,
  work: (session: WriteSession) => Promise<T>,
  explain: (err: unknown) => DialectError,
): Promise<T> {
  // The database's own errors (busy, I/O) as DialectError; SQL errors mean the profile does not fit the table.
  const run = <R>(fn: () => R): R => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof DialectError) throw err;
      if (refused(err)) throw new DialectError('write_failed', (err as Error).message, { cause: err });
      if ((err as { code?: unknown }).code === 'SQLITE_ERROR') throw new DialectError('table_missing', (err as Error).message, { cause: err });
      throw explain(err);
    }
  };
  let savepoints = 0;
  const trackKey = new Map<string, string | null>();

  const session: WriteSession = {
    async readRow(table, key, columns) {
      return run((): CurrentRow | null => {
        const where = key.map((k) => {
          const c = candidates(k);
          return c.length === 1 ? `${quote(k.column)} = ?` : `${quote(k.column)} IN (${c.map(() => '?').join(', ')})`;
        });
        const sql = `SELECT ${[...key.map((k) => quote(k.column)), ...columns.map(quote)].join(', ')} FROM ${tableName(table)} WHERE ${where.join(' AND ')} LIMIT 1`;
        const row = db
          .prepare(sql)
          .raw(true)
          .safeIntegers(true)
          .get(...key.flatMap(candidates).map(bindable)) as unknown[] | undefined;
        if (!row) return null;
        const rowKey: RowKey = { columns: key.map((k) => k.column), values: row.slice(0, key.length) };
        return { key: rowKey, values: row.slice(key.length, key.length + columns.length), changedAt: changedAt(table, rowKey) };
      });
    },

    async matches(table, key, filter) {
      return run(() => {
        const sql = `SELECT 1 FROM ${tableName(table)} WHERE ${keyWhere(key)}${filter ? ` AND ${condition(filter)}` : ''}`;
        const stmt = db.prepare(sql);
        if (!stmt.readonly) throw new DialectError('filter_invalid', 'The filter must only read data');
        return stmt.get(...key.values.map(bindable), ...(filter ? filterValues(filter) : []).map(bindable)) !== undefined;
      });
    },

    async insert(table, values, key) {
      return run(() => {
        const returning = ` RETURNING ${key.map(quote).join(', ')}`;
        const sql =
          values.length === 0
            ? `INSERT INTO ${tableName(table)} DEFAULT VALUES${returning}`
            : `INSERT INTO ${tableName(table)} (${values.map((v) => quote(v.column)).join(', ')}) VALUES (${values.map(() => '?').join(', ')})${returning}`;
        const row = db
          .prepare(sql)
          .raw(true)
          .safeIntegers(true)
          .get(...values.map((v) => bindable(toSqlite(v.type, v.value)))) as unknown[];
        return { columns: key, values: row };
      });
    },

    async update(table, key, values) {
      if (values.length === 0) return;
      run(() =>
        db
          .prepare(`UPDATE ${tableName(table)} SET ${values.map((v) => `${quote(v.column)} = ?`).join(', ')} WHERE ${keyWhere(key)}`)
          .run(...values.map((v) => bindable(toSqlite(v.type, v.value))), ...key.values.map(bindable)),
      );
    },

    async delete(table, key) {
      run(() => db.prepare(`DELETE FROM ${tableName(table)} WHERE ${keyWhere(key)}`).run(...key.values.map(bindable)));
    },

    async change(fn) {
      const name = quote(`_sl_change_${++savepoints}`);
      db.exec(`SAVEPOINT ${name}`);
      try {
        const result = await fn();
        db.exec(`RELEASE ${name}`);
        return result;
      } catch (err) {
        db.exec(`ROLLBACK TO ${name}`);
        db.exec(`RELEASE ${name}`);
        if (err instanceof DialectError || !refused(err)) throw err;
        throw new DialectError('write_failed', (err as Error).message, { cause: err });
      }
    },

    async batchResult(device, batchId) {
      return run(() => (db.prepare('SELECT "result" FROM "_sl_batches" WHERE "device" = ? AND "batch_id" = ?').pluck().get(device, batchId) as string | undefined) ?? null);
    },

    async saveBatchResult(device, batchId, result) {
      run(() => db.prepare('INSERT INTO "_sl_batches" ("device", "batch_id", "result", "applied_at") VALUES (?, ?, ?, ?)').run(device, batchId, result, now()));
    },

    async mappedKey(device, table, temporary) {
      return run(
        () =>
          (db.prepare('SELECT "key" FROM "_sl_keys" WHERE "device" = ? AND "table_name" = ? AND "temporary" = ?').pluck().get(device, table.name, temporary) as
            | string
            | undefined) ?? null,
      );
    },

    async saveMappedKey(device, table, temporary, key) {
      run(() =>
        db
          .prepare('INSERT OR REPLACE INTO "_sl_keys" ("device", "table_name", "temporary", "key", "created_at") VALUES (?, ?, ?, ?, ?)')
          .run(device, table.name, temporary, key, now()),
      );
    },
  };

  function changedAt(table: TableRef, key: RowKey): string | null {
    if (!trackKey.has(table.name)) {
      const registered = exists(db, 'table', '_sl_tables');
      trackKey.set(table.name, registered ? ((db.prepare('SELECT "track_key" FROM "_sl_tables" WHERE "table_name" = ?').pluck().get(table.name) as string | undefined) ?? null) : null);
    }
    const k = trackKey.get(table.name);
    if (!k || !exists(db, 'table', names(k).track)) return null;
    const sql = `SELECT "_sl_changed_at" FROM ${quote(names(k).track)} WHERE ${keyWhere(key)}`;
    return (db.prepare(sql).pluck().get(...key.values.map(bindable)) as string | undefined) ?? null;
  }

  run(() => db.exec('BEGIN IMMEDIATE'));
  try {
    const tracked = exists(db, 'table', '_sl_state');
    run(() => {
      ensureObjects(db);
      if (tracked && origin !== null) db.prepare('UPDATE "_sl_state" SET "origin" = ? WHERE "id" = 1').run(origin);
    });
    const result = await work(session);
    run(() => {
      if (tracked && origin !== null) db.prepare('UPDATE "_sl_state" SET "origin" = NULL WHERE "id" = 1').run();
      db.exec('COMMIT');
    });
    return result;
  } catch (err) {
    if (db.inTransaction) db.exec('ROLLBACK');
    throw err;
  }
}
