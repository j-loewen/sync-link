import { createHash } from 'node:crypto';
import type { ExecuteValues, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { LogicalType, WireValue } from '@sync-link/protocol';
import { DialectError, type CurrentRow, type RowKey, type TableRef, type WriteSession } from '../types';
import { bindable, errno, isSqlError, Params, quote, sqlState, tableName } from './sql';
import { ensureWriteObjects, isoTime, obj, ORIGIN_VARIABLE, trackOf, withSetupLock, type Meta } from './tracking';

/**
 * Write sessions on MySQL/MariaDB: one transaction on one pooled connection, a savepoint per
 * change. Rows a session reads to change them are locked (FOR UPDATE): another writer cannot
 * change them between the merge and the write. Lock waits end after innodb_lock_wait_timeout
 * (sync-link's connections set 10 s).
 */

/**
 * A datetime as MySQL takes it: "YYYY-MM-DD HH:MM:SS[.fff]" in UTC (sync-link's connections use
 * UTC). MySQL refuses a "Z", MariaDB any offset: values with one are converted.
 */
export function mysqlDatetime(v: string): string {
  const m = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d(?::\d\d)?)(\.\d+)?\s*(Z|[+-]\d\d(?::?\d\d)?)?$/i.exec(v.trim());
  if (!m) return v;
  const [, date, time, fraction = '', zone] = m;
  if (!zone || /^(Z|[+-]00(:?00)?)$/i.test(zone)) return `${date} ${time}${fraction}`;
  const d = new Date(v.trim());
  return Number.isNaN(d.getTime()) ? v : d.toISOString().replace('T', ' ').replace('Z', '');
}

/** A device's value as the driver sends it; MySQL converts text to the column's type. */
export function toMysql(type: LogicalType, v: WireValue): unknown {
  if (v === null) return null;
  switch (type.kind) {
    case 'binary':
      return typeof v === 'string' ? Buffer.from(v, 'base64') : v;
    case 'bool':
      return typeof v === 'boolean' ? (v ? 1 : 0) : v;
    case 'datetime':
      return typeof v === 'string' ? mysqlDatetime(v) : v;
    default:
      return v;
  }
}

/** The database refused the change's values: constraints, wrong values, an application's trigger (SIGNAL). */
const REFUSALS = new Set([1048, 1062, 1216, 1217, 1264, 1265, 1292, 1364, 1366, 1367, 1406, 1411, 1451, 1452, 1586, 1644, 1690, 3140, 3819, 4025]);

/** Errors of one change that are the change's fault: the database refused its values. */
export function refused(err: unknown): boolean {
  if (err instanceof RangeError || err instanceof TypeError) return true;
  const n = errno(err);
  if (n === undefined) return false;
  return REFUSALS.has(n) || /^(22|23|45)/.test(sqlState(err) ?? '');
}

/** A named lock per batch (names have at most 64 characters). */
const batchLock = (device: string, batchId: string) => `sync-link batch ${createHash('sha1').update(`${device}\n${batchId}`).digest('hex')}`;

export async function runSession<T>(
  db: PoolConnection,
  meta: Meta,
  origin: string | null,
  work: (session: WriteSession) => Promise<T>,
  explain: (err: unknown) => DialectError,
): Promise<T> {
  const q = async (sql: string, values: unknown[] = []) => (await db.execute<RowDataPacket[]>({ sql, rowsAsArray: true }, values.map(bindable) as ExecuteValues[]))[0] as unknown as unknown[][];
  const exec = async (sql: string, values: unknown[] = []) => (await db.execute<ResultSetHeader>(sql, values.map(bindable) as ExecuteValues[]))[0];
  const text = async (sql: string) => void (await db.query(sql));
  // The database's own errors (connection, deadlock, lock timeout) as DialectError; SQL errors mean the profile does not fit the table.
  const run = async <R>(fn: () => Promise<R>): Promise<R> => {
    try {
      return await fn();
    } catch (err) {
      throw classify(err);
    }
  };
  const classify = (err: unknown): unknown => {
    if (err instanceof DialectError) return err;
    if (refused(err)) return new DialectError('write_failed', (err as Error).message, { cause: err });
    if (isSqlError(err)) return new DialectError('table_missing', (err as Error).message, { cause: err });
    return explain(err);
  };
  let savepoints = 0;
  const locks: string[] = [];
  const tracks = new Map<string, string | null>();
  const autoIncrements = new Map<string, string | null>();
  const keyWhere = (key: RowKey, p: Params) => key.columns.map((c, i) => `${quote(c)} = ${p.add(key.values[i])}`).join(' AND ');

  /** The table's auto-increment column (at most one in MySQL). */
  async function autoIncrement(table: TableRef): Promise<string | null> {
    if (!autoIncrements.has(table.name)) {
      const row = (
        await q(
          `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND EXTRA LIKE '%auto!_increment%' ESCAPE '!'`,
          [table.name],
        )
      )[0];
      autoIncrements.set(table.name, row ? (row[0] as string) : null);
    }
    return autoIncrements.get(table.name)!;
  }

  const session: WriteSession = {
    async readRow(table, key, columns) {
      return run(async (): Promise<CurrentRow | null> => {
        const p = new Params();
        const where = key.map((k) => `${quote(k.column)} = ${p.add(toMysql(k.type, k.value))}`).join(' AND ');
        const sql = `SELECT ${[...key.map((k) => quote(k.column)), ...columns.map(quote)].join(', ')} FROM ${tableName(table)} WHERE ${where} LIMIT 1 FOR UPDATE`;
        const row = (await q(sql, p.values))[0];
        if (!row) return null;
        const rowKey: RowKey = { columns: key.map((k) => k.column), values: row.slice(0, key.length) };
        return { key: rowKey, values: row.slice(key.length, key.length + columns.length), changedAt: await changedAt(table, rowKey) };
      });
    },

    async matches(table, key, filter) {
      return run(async () => {
        const p = new Params();
        const where = keyWhere(key, p);
        const condition = filter ? ` AND ${p.filter(filter)}` : '';
        return (await q(`SELECT 1 FROM ${tableName(table)} WHERE ${where}${condition}`, p.values)).length > 0;
      });
    },

    async insert(table, values, key) {
      return run(async () => {
        const p = new Params();
        const sql =
          values.length === 0
            ? `INSERT INTO ${tableName(table)} () VALUES ()`
            : `INSERT INTO ${tableName(table)} (${values.map((v) => quote(v.column)).join(', ')}) VALUES (${values.map((v) => p.add(toMysql(v.type, v.value))).join(', ')})`;
        await exec(sql, p.values);
        // No RETURNING in MySQL: the key from the values given and the auto-increment value.
        const given = new Map(values.map((v) => [v.column, toMysql(v.type, v.value)]));
        const auto = await autoIncrement(table);
        const keyValues: unknown[] = [];
        for (const column of key) {
          if (given.has(column)) keyValues.push(given.get(column));
          else if (column === auto) keyValues.push((await q('SELECT LAST_INSERT_ID()'))[0]![0]);
          else throw new DialectError('write_failed', `The database filled in the key column ${column} itself; sync-link cannot find out the row's key`);
        }
        // The key as the database stores it (text of the right case, datetimes without "T", ...).
        const k = new Params();
        const stored = (await q(`SELECT ${key.map(quote).join(', ')} FROM ${tableName(table)} WHERE ${key.map((c, i) => `${quote(c)} = ${k.add(keyValues[i])}`).join(' AND ')}`, k.values))[0];
        return { columns: key, values: stored ?? keyValues };
      });
    },

    async update(table, key, values) {
      if (values.length === 0) return;
      await run(async () => {
        const p = new Params();
        const set = values.map((v) => `${quote(v.column)} = ${p.add(toMysql(v.type, v.value))}`).join(', ');
        await exec(`UPDATE ${tableName(table)} SET ${set} WHERE ${keyWhere(key, p)}`, p.values);
      });
    },

    async delete(table, key) {
      await run(async () => {
        const p = new Params();
        await exec(`DELETE FROM ${tableName(table)} WHERE ${keyWhere(key, p)}`, p.values);
      });
    },

    async change(fn) {
      const name = quote(`_sl_change_${++savepoints}`);
      await run(() => text(`SAVEPOINT ${name}`));
      try {
        const result = await fn();
        await run(() => text(`RELEASE SAVEPOINT ${name}`));
        return result;
      } catch (err) {
        // A deadlock rolls back the whole transaction, savepoints included: the original error tells.
        try {
          await text(`ROLLBACK TO SAVEPOINT ${name}`);
          await text(`RELEASE SAVEPOINT ${name}`);
        } catch {
          throw classify(err);
        }
        if (err instanceof DialectError || !refused(err)) throw err;
        throw new DialectError('write_failed', (err as Error).message, { cause: err });
      }
    },

    async batchResult(device, batchId) {
      return run(async () => {
        // A device that sends a batch again while the first try still runs waits for it, then gets its result.
        const name = batchLock(device, batchId);
        const got = (await q('SELECT GET_LOCK(?, 30)', [name]))[0]?.[0];
        if (Number(got) !== 1) throw new DialectError('db_unavailable', 'The batch is still being applied by another request; try again.');
        locks.push(name);
        const row = (await q(`SELECT \`result\` FROM ${obj(meta, '_sl_batches')} WHERE \`device\` = ? AND \`batch_id\` = ?`, [device, batchId]))[0];
        return row ? (row[0] as string) : null;
      });
    },

    async saveBatchResult(device, batchId, result) {
      await run(() =>
        exec(`INSERT INTO ${obj(meta, '_sl_batches')} (\`device\`, \`batch_id\`, \`result\`, \`applied_at\`) VALUES (?, ?, ?, ?)`, [
          device,
          batchId,
          result,
          new Date().toISOString(),
        ]),
      );
    },

    async mappedKey(device, table, temporary) {
      return run(async () => {
        const row = (await q(`SELECT \`key\` FROM ${obj(meta, '_sl_keys')} WHERE \`device\` = ? AND \`table_name\` = ? AND \`temporary\` = ?`, [device, table.name, temporary]))[0];
        return row ? (row[0] as string) : null;
      });
    },

    async saveMappedKey(device, table, temporary, key) {
      const now = new Date().toISOString();
      await run(() =>
        exec(
          `INSERT INTO ${obj(meta, '_sl_keys')} (\`device\`, \`table_name\`, \`temporary\`, \`key\`, \`created_at\`) VALUES (?, ?, ?, ?, ?) ` +
            `ON DUPLICATE KEY UPDATE \`key\` = ?, \`created_at\` = ?`,
          [device, table.name, temporary, key, now, key, now],
        ),
      );
    },
  };

  async function changedAt(table: TableRef, key: RowKey): Promise<string | null> {
    if (!tracks.has(table.name)) tracks.set(table.name, await trackOf(db, meta, table));
    const track = tracks.get(table.name);
    if (!track) return null;
    const p = new Params();
    const row = (await q(`SELECT \`_sl_changed_at\` FROM ${track} WHERE ${keyWhere(key, p)}`, p.values))[0];
    return row ? isoTime(row[0]) : null;
  }

  try {
    if (origin !== null) await run(() => exec(`SET ${ORIGIN_VARIABLE} = ?`, [origin]));
    await run(() => text('START TRANSACTION'));
    try {
      const result = await work(session);
      await run(() => text('COMMIT'));
      return result;
    } catch (err) {
      await text('ROLLBACK').catch(() => undefined);
      throw err;
    }
  } finally {
    // The connection goes back to the pool: nothing else may be recorded with this origin.
    await text(`SET ${ORIGIN_VARIABLE} = NULL`);
    for (const name of locks) await q('SELECT RELEASE_LOCK(?)', [name]);
  }
}

/** Creates the session tables once (DDL commits on its own in MySQL: never inside a session). */
export async function prepareSessions(db: PoolConnection, meta: Meta, explain: (err: unknown) => DialectError) {
  try {
    await withSetupLock(db, meta, () => ensureWriteObjects(db, meta));
  } catch (err) {
    throw explain(err);
  }
}
