import type pg from 'pg';
import type { LogicalType, WireValue } from '@sync-link/protocol';
import { DialectError, type CurrentRow, type RowKey, type TableRef, type WriteSession } from '../types';
import { bindable, isSqlError, Params, pgCode, quote, tableName } from './sql';
import { ensureWriteObjects, isoTime, obj, ORIGIN_SETTING, trackOf, type Meta } from './tracking';

/**
 * Write sessions on PostgreSQL: one transaction on one pooled connection, a savepoint per change.
 * Rows a session reads to change them are locked (FOR UPDATE): another writer cannot change
 * them between the merge and the write.
 */

/** A device's value as the driver sends it; PostgreSQL converts the text to the column's type. */
export function toPostgres(type: LogicalType, v: WireValue): unknown {
  if (v === null) return null;
  if (type.kind === 'binary' && typeof v === 'string') return Buffer.from(v, 'base64');
  return v;
}

/** Errors of one change that are the change's fault: the database refused its values. */
export function refused(err: unknown): boolean {
  if (err instanceof RangeError || err instanceof TypeError) return true;
  const code = pgCode(err);
  // 22: data exception (invalid input, too long, out of range), 23: integrity constraint, P0001: RAISE in a trigger.
  return code !== undefined && (code.startsWith('22') || code.startsWith('23') || code === 'P0001');
}

/** Waits at most this long for rows other writers hold, then gives up (the device retries later). */
const LOCK_TIMEOUT = '10s';

export async function runSession<T>(
  db: pg.PoolClient,
  meta: Meta,
  origin: string | null,
  work: (session: WriteSession) => Promise<T>,
  explain: (err: unknown) => DialectError,
): Promise<T> {
  const q = async (text: string, values: unknown[] = []) => db.query({ text, values: values.map(bindable), rowMode: 'array' });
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
    if (isSqlError(err) && pgCode(err) !== '42501') return new DialectError('table_missing', (err as Error).message, { cause: err });
    return explain(err);
  };
  let savepoints = 0;
  const tracks = new Map<string, string | null>();
  const keyWhere = (key: RowKey, p: Params) => key.columns.map((c, i) => `${quote(c)} = ${p.add(key.values[i])}`).join(' AND ');

  const session: WriteSession = {
    async readRow(table, key, columns) {
      return run(async (): Promise<CurrentRow | null> => {
        const p = new Params();
        const where = key.map((k) => `${quote(k.column)} = ${p.add(toPostgres(k.type, k.value))}`).join(' AND ');
        const sql = `SELECT ${[...key.map((k) => quote(k.column)), ...columns.map(quote)].join(', ')} FROM ${tableName(table)} WHERE ${where} LIMIT 1 FOR UPDATE`;
        const row = (await q(sql, p.values)).rows[0] as unknown[] | undefined;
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
        return (await q(`SELECT 1 FROM ${tableName(table)} WHERE ${where}${condition}`, p.values)).rows.length > 0;
      });
    },

    async insert(table, values, key) {
      return run(async () => {
        const p = new Params();
        const returning = ` RETURNING ${key.map(quote).join(', ')}`;
        const sql =
          values.length === 0
            ? `INSERT INTO ${tableName(table)} DEFAULT VALUES${returning}`
            : `INSERT INTO ${tableName(table)} (${values.map((v) => quote(v.column)).join(', ')}) VALUES (${values.map((v) => p.add(toPostgres(v.type, v.value))).join(', ')})${returning}`;
        const row = (await q(sql, p.values)).rows[0] as unknown[];
        return { columns: key, values: row };
      });
    },

    async update(table, key, values) {
      if (values.length === 0) return;
      await run(async () => {
        const p = new Params();
        const set = values.map((v) => `${quote(v.column)} = ${p.add(toPostgres(v.type, v.value))}`).join(', ');
        await q(`UPDATE ${tableName(table)} SET ${set} WHERE ${keyWhere(key, p)}`, p.values);
      });
    },

    async delete(table, key) {
      await run(async () => {
        const p = new Params();
        await q(`DELETE FROM ${tableName(table)} WHERE ${keyWhere(key, p)}`, p.values);
      });
    },

    async change(fn) {
      const name = quote(`_sl_change_${++savepoints}`);
      await run(() => db.query(`SAVEPOINT ${name}`));
      try {
        const result = await fn();
        await run(() => db.query(`RELEASE SAVEPOINT ${name}`));
        return result;
      } catch (err) {
        await run(() => db.query(`ROLLBACK TO SAVEPOINT ${name}`));
        await run(() => db.query(`RELEASE SAVEPOINT ${name}`));
        if (err instanceof DialectError || !refused(err)) throw err;
        throw new DialectError('write_failed', (err as Error).message, { cause: err });
      }
    },

    async batchResult(device, batchId) {
      return run(async () => {
        // A device that sends a batch again while the first try still runs waits for it, then gets its result.
        await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`sync-link batch ${device}\n${batchId}`]);
        const row = (await q(`SELECT "result" FROM ${obj(meta, '_sl_batches')} WHERE "device" = $1 AND "batch_id" = $2`, [device, batchId])).rows[0];
        return row ? (row[0] as string) : null;
      });
    },

    async saveBatchResult(device, batchId, result) {
      await run(() =>
        q(`INSERT INTO ${obj(meta, '_sl_batches')} ("device", "batch_id", "result", "applied_at") VALUES ($1, $2, $3, $4)`, [device, batchId, result, new Date().toISOString()]),
      );
    },

    async mappedKey(device, table, temporary) {
      return run(async () => {
        const row = (await q(`SELECT "key" FROM ${obj(meta, '_sl_keys')} WHERE "device" = $1 AND "table_name" = $2 AND "temporary" = $3`, [device, keyTable(table), temporary])).rows[0];
        return row ? (row[0] as string) : null;
      });
    },

    async saveMappedKey(device, table, temporary, key) {
      await run(() =>
        q(
          `INSERT INTO ${obj(meta, '_sl_keys')} ("device", "table_name", "temporary", "key", "created_at") VALUES ($1, $2, $3, $4, $5) ` +
            `ON CONFLICT ("device", "table_name", "temporary") DO UPDATE SET "key" = EXCLUDED."key", "created_at" = EXCLUDED."created_at"`,
          [device, keyTable(table), temporary, key, new Date().toISOString()],
        ),
      );
    },
  };

  async function changedAt(table: TableRef, key: RowKey): Promise<string | null> {
    const id = `${table.schema ?? ''}.${table.name}`;
    if (!tracks.has(id)) tracks.set(id, await trackOf(db, meta, table));
    const track = tracks.get(id);
    if (!track) return null;
    const p = new Params();
    const row = (await q(`SELECT ${isoTime('"_sl_changed_at"')} FROM ${track} WHERE ${keyWhere(key, p)}`, p.values)).rows[0];
    return row ? (row[0] as string) : null;
  }

  await run(() => db.query('BEGIN'));
  try {
    await run(async () => {
      await db.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
      if (origin !== null) await db.query('SELECT set_config($1, $2, true)', [ORIGIN_SETTING, origin]);
    });
    const result = await work(session);
    await run(() => db.query('COMMIT'));
    return result;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

/** Creates the session tables once (in a transaction of its own: DDL inside a session would hold its locks). */
export async function prepareSessions(db: pg.PoolClient, meta: Meta, explain: (err: unknown) => DialectError) {
  try {
    await db.query('BEGIN');
    await ensureWriteObjects(db, meta);
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw explain(err);
  }
}

/** Temporary keys are stored per table: schema and name. */
const keyTable = (t: TableRef) => (t.schema ? `${t.schema}.${t.name}` : t.name);
