import { createHash } from 'node:crypto';
import sql from 'mssql';
import type { LogicalType, WireValue } from '@sync-link/protocol';
import { DialectError, type CurrentRow, type RowKey, type TableRef, type WriteSession } from '../types';
import { columnType, CONTENTION_ERRORS, errno, messageOf, isSqlError, literal, Params, quote, readExpr, tableName, values, type ColumnTypes, type Db } from './sql';
import { changedAtExpr, columnTypes, ensureWriteObjects, isoTime, lockSetup, ORIGIN_KEY, qualified, schemaOf, trackOf, type Meta } from './tracking';
import { mssqlDeclaration } from './types';

/**
 * Write sessions on SQL Server: one READ COMMITTED transaction, a savepoint per change. Rows a
 * session reads to change them are locked (UPDLOCK) until it ends: another writer cannot change
 * them between the merge and the write. Lock waits end after LOCK_TIMEOUT (sync-link's
 * transactions set 10 s).
 */

/**
 * A datetime as SQL Server takes it whatever the column's type and the session's date format:
 * "YYYY-MM-DDTHH:MM:SS[.fff]". Values with a zone are converted to UTC (and stored without it;
 * a datetimeoffset column takes them as +00:00).
 */
export function mssqlDatetime(v: string): string {
  const m = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d(?::\d\d)?)(\.\d+)?\s*(Z|[+-]\d\d(?::?\d\d)?)?$/i.exec(v.trim());
  if (!m) return v;
  const [, date, time, fraction = '', zone] = m;
  if (!zone || /^(Z|[+-]00(:?00)?)$/i.test(zone)) return `${date}T${time}${fraction.slice(0, 8)}`;
  const d = new Date(v.trim());
  return Number.isNaN(d.getTime()) ? v : d.toISOString().replace('Z', '');
}

/** A device's value as the driver sends it; SQL Server converts text to the column's type. */
export function toMssql(type: LogicalType, v: WireValue): unknown {
  if (v === null) return null;
  switch (type.kind) {
    case 'binary':
      return typeof v === 'string' ? Buffer.from(v, 'base64') : v;
    case 'datetime':
      return typeof v === 'string' ? mssqlDatetime(v) : v;
    case 'time':
      // SQL Server refuses more than seven digits.
      return typeof v === 'string' ? v.replace(/(\.\d{7})\d+$/, '$1') : v;
    case 'int64':
      return typeof v === 'string' && /^-?\d+$/.test(v) ? BigInt(v) : v;
    default:
      return v;
  }
}

/**
 * The database refused the change's values: NULL, constraints, unique keys, conversions,
 * overflows, truncation, identity or computed columns, an application's trigger (errors 50000+).
 */
const REFUSALS = new Set([515, 547, 2601, 2627, 8152, 2628, 245, 8114, 8115, 220, 232, 241, 242, 295, 296, 517, 544, 271, 8102, 9809, 3621, 6522]);

/** Errors of one change that are the change's fault: the database refused its values. */
export function refused(err: unknown): boolean {
  if (err instanceof RangeError || err instanceof TypeError) return true;
  const n = errno(err);
  if (n === undefined) return false;
  return REFUSALS.has(n) || n >= 50000;
}

/**
 * A refused change ended the whole transaction: an application's trigger that raised an error
 * (triggers run with XACT_ABORT on) or rolled back. The session runs its work again, with that
 * change refused at once (`MssqlDialect.session`), so the other changes still apply.
 */
export class TransactionLost extends DialectError {
  constructor(
    /** The change's number in the session (1, 2, ...). */
    readonly index: number,
    readonly refusal: DialectError,
  ) {
    super('transaction_lost', refusal.message, { cause: refusal });
  }
}

/** An application lock per batch. */
const batchLock = (device: string, batchId: string) => `sync-link batch ${createHash('sha1').update(`${device}\n${batchId}`).digest('hex')}`;

export async function runSession<T>(
  db: Db,
  meta: Meta,
  origin: string | null,
  work: (session: WriteSession) => Promise<T>,
  explain: (err: unknown) => DialectError,
  /** Changes (by number) refused in an earlier run of the session that the refusal ended. */
  refusedBefore: ReadonlyMap<number, DialectError> = new Map(),
): Promise<T> {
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
    if (refused(err)) return new DialectError('write_failed', messageOf(err), { cause: err });
    const n = errno(err);
    if (n !== undefined && CONTENTION_ERRORS.has(n)) return explain(err);
    if (isSqlError(err)) return new DialectError('table_missing', messageOf(err), { cause: err });
    return explain(err);
  };
  let savepoints = 0;
  const tracks = new Map<string, string | null>();
  const typeCache = new Map<string, ColumnTypes>();
  const ref = (table: TableRef) => qualified(schemaOf(meta, table), table.name);
  async function types(table: TableRef): Promise<ColumnTypes> {
    const name = ref(table);
    if (!typeCache.has(name)) typeCache.set(name, await columnTypes(db, name));
    return typeCache.get(name)!;
  }
  const keyWhere = (key: RowKey, t: ColumnTypes, p: Params, alias = '') => key.columns.map((c, i) => `${alias}${quote(c)} = ${p.typed(key.values[i], columnType(t, c))}`).join(' AND ');
  const read = (c: string, t: ColumnTypes) => readExpr(quote(c), columnType(t, c));

  const session: WriteSession = {
    async readRow(table, key, columns) {
      return run(async (): Promise<CurrentRow | null> => {
        const t = await types(table);
        const p = new Params();
        const where = key.map((k) => `${quote(k.column)} = ${p.typed(toMssql(k.type, k.value), columnType(t, k.column))}`).join(' AND ');
        const select = [...key.map((k) => read(k.column, t)), ...columns.map((c) => read(c, t))].join(', ');
        const row = (await db.arrays(`SELECT TOP (1) ${select} FROM ${tableName(table)} WITH (UPDLOCK, ROWLOCK) WHERE ${where}`, p)).rows[0];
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
        // OUTPUT ... INTO: a plain OUTPUT clause is refused on tables with triggers (sync-link's own).
        const declare = key
          .map((c) => {
            const type = columnType(t, c);
            const decl = !type ? 'sql_variant' : ['timestamp', 'rowversion'].includes(type.type.toLowerCase()) ? 'binary(8)' : mssqlDeclaration(type);
            return `${quote(c)} ${decl}`;
          })
          .join(', ');
        const output = `OUTPUT ${key.map((c) => `inserted.${quote(c)}`).join(', ')} INTO @out`;
        const insert =
          vals.length === 0
            ? `INSERT INTO ${tableName(table)} ${output} DEFAULT VALUES`
            : `INSERT INTO ${tableName(table)} (${vals.map((v) => quote(v.column)).join(', ')}) ${output} VALUES (${vals.map((v) => p.add(toMssql(v.type, v.value))).join(', ')})`;
        const { rows } = await db.arrays(`DECLARE @out TABLE (${declare}); ${insert}; SELECT ${key.map((c) => read(c, t)).join(', ')} FROM @out`, p);
        const stored = rows[0];
        if (!stored) throw new DialectError('write_failed', `The database did not insert the row into ${table.name} (an INSTEAD OF trigger?)`);
        return { columns: key, values: stored };
      });
    },

    async update(table, key, vals) {
      if (vals.length === 0) return;
      await run(async () => {
        const t = await types(table);
        const p = new Params();
        const set = vals.map((v) => `${quote(v.column)} = ${p.add(toMssql(v.type, v.value))}`).join(', ');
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
      const index = ++savepoints;
      const known = refusedBefore.get(index);
      if (known) throw known;
      const name = quote(`sl_change_${index}`);
      await run(() => db.run(`SAVE TRANSACTION ${name}`));
      try {
        return await fn();
      } catch (err) {
        let state: number | undefined;
        try {
          state = (await db.rows<{ s: number }>('SELECT XACT_STATE() AS s'))[0]?.s;
        } catch {
          state = undefined;
        }
        if (state === 1) {
          try {
            await db.run(`ROLLBACK TRANSACTION ${name}`);
          } catch {
            throw classify(err);
          }
          if (err instanceof DialectError || !refused(err)) throw err;
          throw new DialectError('write_failed', messageOf(err), { cause: err });
        }
        // The transaction is gone (or doomed): everything is undone.
        const reason = classify(err);
        if (reason instanceof DialectError && reason.code === 'write_failed') throw new TransactionLost(index, reason);
        throw reason;
      }
    },

    async batchResult(device, batchId) {
      return run(async () => {
        // A device that sends a batch again while the first try still runs waits for it, then gets its result.
        const got = await db.rows<{ r: number }>(
          `DECLARE @r int; EXEC @r = sp_getapplock @Resource = @p1, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 30000; SELECT @r AS r`,
          values(batchLock(device, batchId)),
        );
        if ((got[0]?.r ?? -1) < 0) throw new DialectError('db_unavailable', 'The batch is still being applied by another request; try again.');
        const row = (await db.rows<{ result: string }>(`SELECT [result] FROM ${qualified(meta.schema, '_sl_batches')} WHERE [device] = @p1 AND [batch_id] = @p2`, values(device, batchId)))[0];
        return row ? row.result : null;
      });
    },

    async saveBatchResult(device, batchId, result) {
      await run(() =>
        db.run(
          `INSERT INTO ${qualified(meta.schema, '_sl_batches')} ([device], [batch_id], [result], [applied_at]) VALUES (@p1, @p2, @p3, @p4)`,
          values(device, batchId, result, new Date().toISOString()),
        ),
      );
    },

    async mappedKey(device, table, temporary) {
      return run(async () => {
        const row = (
          await db.rows<{ key: string }>(
            `SELECT [key] FROM ${qualified(meta.schema, '_sl_keys')} WHERE [device] = @p1 AND [table_name] = @p2 AND [temporary] = @p3`,
            values(device, keysTable(table), temporary),
          )
        )[0];
        return row ? row.key : null;
      });
    },

    async saveMappedKey(device, table, temporary, key) {
      const keys = qualified(meta.schema, '_sl_keys');
      await run(() =>
        db.run(
          `UPDATE ${keys} SET [key] = @p4, [created_at] = @p5 WHERE [device] = @p1 AND [table_name] = @p2 AND [temporary] = @p3;
           IF @@ROWCOUNT = 0 INSERT INTO ${keys} ([device], [table_name], [temporary], [key], [created_at]) VALUES (@p1, @p2, @p3, @p4, @p5)`,
          values(device, keysTable(table), temporary, key, new Date().toISOString()),
        ),
      );
    },
  };

  /** A table in _sl_keys: schema.name. */
  const keysTable = (table: TableRef) => `${schemaOf(meta, table)}.${table.name}`;

  async function changedAt(table: TableRef, key: RowKey, t: ColumnTypes): Promise<string | null> {
    const name = ref(table);
    if (!tracks.has(name)) tracks.set(name, await trackOf(db, meta, table));
    const track = tracks.get(name);
    if (!track) return null;
    const p = new Params();
    const row = (await db.rows<{ at: string }>(`SELECT ${changedAtExpr('[_sl_changed_at]')} AS at FROM ${track} WHERE ${keyWhere(key, t, p)}`, p))[0];
    return row ? isoTime(row.at) : null;
  }

  // sql_variant holds at most nvarchar(4000): not the nvarchar(max) text is bound as by default.
  const setOrigin = (value: string | null) =>
    db.run(`EXEC sp_set_session_context @key = ${literal(ORIGIN_KEY)}, @value = @p1`, [{ type: sql.NVarChar(255), value: value?.slice(0, 255) ?? null }]);
  await run(() => setOrigin(origin));
  try {
    return await work(session);
  } finally {
    // The connection goes back to the pool: nothing else may be recorded with this origin.
    // (Before the commit: the trigger reads it while the statements run.)
    await setOrigin(null).catch(() => undefined);
  }
}

/** Creates the session tables once, in a transaction of their own. */
export async function prepareSessions(db: Db, meta: Meta) {
  await lockSetup(db, meta);
  await ensureWriteObjects(db, meta);
}
