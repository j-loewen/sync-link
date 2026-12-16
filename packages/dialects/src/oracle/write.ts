import { createHash } from 'node:crypto';
import oracledb from 'oracledb';
import type { LogicalType, WireValue } from '@sync-link/protocol';
import { DialectError, type CurrentRow, type RowKey, type TableRef, type WriteSession } from '../types';
import { columnType, CONTENTION_ERRORS, errno, isSqlError, isTimeout, messageOf, Params, quote, readExpr, tableName, values, type ColumnTypes, type Db } from './sql';
import { BATCH_LOCKS, changedAtExpr, columnTypes, ensureWriteObjects, located, LOCK_WAIT_S, LOCKS, obj, ORIGIN, tracksOf, type Meta } from './tracking';
import { valueKind } from './types';

/**
 * Write sessions on Oracle: one transaction (READ COMMITTED), a savepoint per change. A failed
 * statement only undoes itself in Oracle, so a refused change never ends the transaction. Rows a
 * session reads to change them are locked (SELECT ... FOR UPDATE WAIT) until it ends: another
 * writer cannot change them between the merge and the write.
 */

/** A device's value as the driver binds it; datetimes go through `Params.typed` (text in a fixed format). */
export function toOracle(type: LogicalType, v: WireValue): unknown {
  if (v === null) return null;
  switch (type.kind) {
    case 'binary':
      return typeof v === 'string' ? Buffer.from(v, 'base64') : v;
    case 'int64':
      return typeof v === 'string' && /^-?\d+$/.test(v) ? BigInt(v) : v;
    default:
      return v;
  }
}

/**
 * The database refused the change's values: NULL, constraints, unique keys, conversions,
 * overflows, too long values, virtual or identity columns, an application's trigger
 * (RAISE_APPLICATION_ERROR: 20000-20999, or anything raised in a trigger: ORA-04088).
 */
const REFUSALS = new Set([
  1, 1400, 1407, 1438, 1426, 1476, 1722, 1830, 1839, 1840, 1841, 1843, 1847, 1850, 1851, 1852, 1858, 1861, 1863, 1864, 1877, 1878, 1879, 1882, 1883, 2290, 2291, 2292, 12899,
  932, 1461, 1465, 1489, 1733, 6502, 6512, 4088, 4091, 4098, 22835, 32795, 54013, 54017,
]);

/** Errors of one change that are the change's fault: the database refused its values. */
export function refused(err: unknown): boolean {
  if (err instanceof RangeError || err instanceof TypeError) return true;
  const n = errno(err);
  if (n === undefined) return false;
  return REFUSALS.has(n) || (n >= 20000 && n <= 20999);
}

/**
 * What a refusal says: the first line (the lines after it are where it happened: ORA-06512,
 * ORA-04088); an application's own error (RAISE_APPLICATION_ERROR) without its number.
 */
export function refusal(err: unknown): string {
  const first = messageOf(err).split('\n')[0]!.trim();
  const n = errno(err);
  return n !== undefined && n >= 20000 && n <= 20999 ? first.replace(/^ORA-2\d{4}:\s*/, '') : first;
}

/** The `_sl_locks` row of a batch. */
const batchLock = (device: string, batchId: string) => createHash('sha1').update(`${device}\n${batchId}`).digest().readUInt32BE(0) % BATCH_LOCKS;

export async function runSession<T>(db: Db, meta: Meta, origin: string | null, work: (session: WriteSession) => Promise<T>, explain: (err: unknown) => DialectError): Promise<T> {
  // The database's own errors (connection, deadlock, lock waits) as DialectError; SQL errors mean the profile does not fit the table.
  const run = async <R>(fn: () => Promise<R>): Promise<R> => {
    try {
      return await fn();
    } catch (err) {
      throw classify(err);
    }
  };
  const classify = (err: unknown): unknown => {
    if (err instanceof DialectError) return err;
    if (refused(err)) return new DialectError('write_failed', refusal(err), { cause: err });
    const n = errno(err);
    if ((n !== undefined && CONTENTION_ERRORS.has(n)) || isTimeout(err)) return explain(err);
    if (isSqlError(err)) return new DialectError('table_missing', messageOf(err), { cause: err });
    return explain(err);
  };
  let savepoints = 0;
  const tracks = new Map<string, string | null>();
  const typeCache = new Map<string, ColumnTypes>();
  const ref = (table: TableRef) => {
    const t = located(meta, table);
    return `${t.schema}.${t.name}`;
  };
  async function types(table: TableRef): Promise<ColumnTypes> {
    const name = ref(table);
    if (!typeCache.has(name)) typeCache.set(name, (await columnTypes(db, [located(meta, table)]))[0]!);
    return typeCache.get(name)!;
  }
  const keyWhere = (key: RowKey, t: ColumnTypes, p: Params) => key.columns.map((c, i) => `${quote(c)} = ${p.typed(key.values[i], columnType(t, c))}`).join(' AND ');
  const read = (c: string, t: ColumnTypes) => readExpr(quote(c), columnType(t, c));

  const session: WriteSession = {
    async readRow(table, key, columns) {
      return run(async (): Promise<CurrentRow | null> => {
        const t = await types(table);
        const p = new Params();
        const where = key.map((k) => `${quote(k.column)} = ${p.typed(toOracle(k.type, k.value), columnType(t, k.column))}`).join(' AND ');
        const select = [...key.map((k) => read(k.column, t)), ...columns.map((c) => read(c, t))].join(', ');
        const row = (await db.arrays(`SELECT ${select} FROM ${tableName(table)} WHERE ${where} FOR UPDATE WAIT ${LOCK_WAIT_S}`, p)).rows[0];
        if (!row) return null;
        const rowKey: RowKey = { columns: key.map((k) => k.column), values: row.slice(0, key.length) };
        return { key: rowKey, values: row.slice(key.length, key.length + columns.length), changedAt: await changedAt(table, rowKey, t) };
      });
    },

    async matches(table, key, filter) {
      return run(async () => {
        const t = await types(table);
        const p = new Params();
        const where = keyWhere(key, t, p);
        const condition = filter ? ` AND ${p.filter(filter)}` : '';
        return (await db.arrays(`SELECT 1 FROM ${tableName(table)} WHERE ${where}${condition}`, p)).rows.length > 0;
      });
    },

    async insert(table, vals, key) {
      return run(async () => {
        const t = await types(table);
        const p = new Params();
        // Oracle has no DEFAULT VALUES: a column set to its default stands in for none.
        const first = vals.length === 0 ? [...t.keys()][0] : undefined;
        const columns = vals.length === 0 ? (first ? [quote(first)] : []) : vals.map((v) => quote(v.column));
        const given = vals.length === 0 ? ['DEFAULT'] : vals.map((v) => p.typed(toOracle(v.type, v.value), columnType(t, v.column)));
        // The key back as sync-link reads it (text for exact values), bytes as bytes.
        const out: Record<string, unknown> = {};
        const returning = key.map((c, i) => {
          const type = columnType(t, c);
          const kind = valueKind(type);
          out[`o${i + 1}`] =
            kind === 'binary' ? { dir: oracledb.BIND_OUT, type: oracledb.DB_TYPE_RAW, maxSize: 32767 } : { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 32767 };
          return kind === 'binary' ? quote(c) : kind === 'int' || kind === 'bigint' ? `TO_CHAR(${quote(c)})` : readExpr(quote(c), type);
        });
        const { out: result } = await db.call<Record<string, unknown[]>>(
          `INSERT INTO ${tableName(table)} (${columns.join(', ')}) VALUES (${given.join(', ')}) RETURNING ${returning.join(', ')} INTO ${key.map((_, i) => `:o${i + 1}`).join(', ')}`,
          { ...p.binds, ...out },
        );
        const stored = key.map((c, i) => {
          const v = result[`o${i + 1}`]?.[0] ?? null;
          const kind = valueKind(columnType(t, c));
          if (typeof v === 'string' && kind === 'int') return Number(v);
          if (typeof v === 'string' && kind === 'bigint') return BigInt(v);
          return v;
        });
        return { columns: key, values: stored };
      });
    },

    async update(table, key, vals) {
      if (vals.length === 0) return;
      await run(async () => {
        const t = await types(table);
        const p = new Params();
        const set = vals.map((v) => `${quote(v.column)} = ${p.typed(toOracle(v.type, v.value), columnType(t, v.column))}`).join(', ');
        await db.run(`UPDATE ${tableName(table)} SET ${set} WHERE ${keyWhere(key, t, p)}`, p);
      });
    },

    async delete(table, key) {
      await run(async () => {
        const t = await types(table);
        const p = new Params();
        await db.run(`DELETE FROM ${tableName(table)} WHERE ${keyWhere(key, t, p)}`, p);
      });
    },

    async change(fn) {
      const name = `sl_change_${++savepoints}`;
      await run(() => db.run(`SAVEPOINT ${name}`));
      try {
        return await fn();
      } catch (err) {
        try {
          await db.run(`ROLLBACK TO SAVEPOINT ${name}`);
        } catch {
          throw classify(err);
        }
        if (err instanceof DialectError || !refused(err)) throw err;
        throw new DialectError('write_failed', messageOf(err), { cause: err });
      }
    },

    async batchResult(device, batchId) {
      return run(async () => {
        // A device that sends a batch again while the first try still runs waits for it, then gets its result.
        try {
          await db.rows(`SELECT "id" FROM ${obj(meta, LOCKS)} WHERE "id" = :p1 FOR UPDATE WAIT 30`, values(batchLock(device, batchId)));
        } catch (err) {
          if (errno(err) === 30006) throw new DialectError('db_unavailable', 'The batch is still being applied by another request; try again.', { cause: err });
          throw err;
        }
        const row = (await db.rows<{ result: string }>(`SELECT "result" AS "result" FROM ${obj(meta, '_sl_batches')} WHERE "device" = :p1 AND "batch_id" = :p2`, values(device, batchId)))[0];
        return row ? row.result : null;
      });
    },

    async saveBatchResult(device, batchId, result) {
      await run(() =>
        db.run(`INSERT INTO ${obj(meta, '_sl_batches')} ("device", "batch_id", "result", "applied_at") VALUES (:p1, :p2, :p3, :p4)`, values(device, batchId, result, new Date().toISOString())),
      );
    },

    async mappedKey(device, table, temporary) {
      return run(async () => {
        const row = (
          await db.rows<{ key: string }>(
            `SELECT "key" AS "key" FROM ${obj(meta, '_sl_keys')} WHERE "device" = :p1 AND "table_name" = :p2 AND "temporary" = :p3`,
            values(device, ref(table), temporary),
          )
        )[0];
        return row ? row.key : null;
      });
    },

    async saveMappedKey(device, table, temporary, key) {
      await run(() =>
        db.run(
          `MERGE INTO ${obj(meta, '_sl_keys')} k USING (SELECT :p1 AS "device", :p2 AS "table_name", :p3 AS "temporary" FROM dual) s
           ON (k."device" = s."device" AND k."table_name" = s."table_name" AND k."temporary" = s."temporary")
           WHEN MATCHED THEN UPDATE SET k."key" = :p4, k."created_at" = :p5
           WHEN NOT MATCHED THEN INSERT ("device", "table_name", "temporary", "key", "created_at") VALUES (s."device", s."table_name", s."temporary", :p4, :p5)`,
          values(device, ref(table), temporary, key, new Date().toISOString()),
        ),
      );
    },
  };

  async function changedAt(table: TableRef, key: RowKey, t: ColumnTypes): Promise<string | null> {
    const name = ref(table);
    if (!tracks.has(name)) tracks.set(name, (await tracksOf(db, meta, [located(meta, table)]))[0] ?? null);
    const track = tracks.get(name);
    if (!track) return null;
    const p = new Params();
    const row = (await db.rows<{ at: string | null }>(`SELECT ${changedAtExpr('"_sl_changed_at"')} AS "at" FROM ${track} WHERE ${keyWhere(key, t, p)}`, p))[0];
    return row?.at ?? null;
  }

  // The trigger reads the origin from sync-link's temporary table; its row goes with the transaction.
  if (origin !== null) await run(() => db.run(`INSERT INTO ${obj(meta, ORIGIN)} ("origin") VALUES (:p1)`, values(origin.slice(0, 255))));
  return work(session);
}

/** Creates the session tables once (commits). */
export async function prepareSessions(db: Db, meta: Meta) {
  await ensureWriteObjects(db, meta);
  await db.connection.commit();
}
