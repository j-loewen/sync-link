import sql from 'mssql';
import type { DbColumn, DbForeignKey, DbSchema, DbTable, TrackingInfo } from '@sync-link/protocol';
import {
  DialectError,
  type ChangeQuery,
  type ChangeSummary,
  type Dialect,
  type MssqlSettings,
  type PreviewQuery,
  type PreviewRows,
  type QueryResult,
  type RecordedChange,
  type RecordedChanges,
  type SnapshotQuery,
  type SqlFilter,
  type TableRef,
  type WriteSession,
} from '../types';
import { checkEnclosed, columnType, Db, errno, explain, messageOf, isSqlError, isTimeout, Params, quote, readExpr, tableName, values, type ColumnTypes } from './sql';
import * as tracking from './tracking';
import { mssqlDeclaration, mssqlLogicalType } from './types';
import { DbClock } from '../clock';
import { prepareSessions, runSession, TransactionLost } from './write';

/** How long the admin's queries (previews, filter checks, the user source) may run. */
const ADMIN_TIMEOUT_MS = 30_000;
/** How long sync-link waits for another transaction's locks. */
const LOCK_TIMEOUT_MS = 10_000;
/** Connections whose session has sync-link's lock timeout. */
const lockTimeoutSet = new WeakSet<object>();

interface TableRow {
  id: number;
  schema: string;
  name: string;
}
interface ColumnRow {
  tableId: number;
  name: string;
  type: string;
  maxLength: number;
  precision: number;
  scale: number;
  nullable: boolean;
  identity: boolean;
  generated: boolean;
  defaultValue: string | null;
}
interface IndexRow {
  tableId: number;
  indexId: number;
  primary: boolean;
  column: string;
}
interface ForeignKeyRow {
  tableId: number;
  fkId: number;
  column: string;
  refSchema: string;
  refTable: string;
  refColumn: string;
}

/** SQL Server's product names by major version. */
const RELEASES: Record<number, string> = { 13: '2016', 14: '2017', 15: '2019', 16: '2022', 17: '2025' };

/**
 * SQL Server (2016+) or Azure SQL target database. sync-link's objects live in their own schema
 * (DB_META_SCHEMA) plus one trigger per tracked table; everything else is only read and written
 * like any other application does.
 */
export class MssqlDialect implements Dialect {
  readonly type = 'mssql';
  readonly target: string;
  private pool: sql.ConnectionPool | null = null;
  private connecting: Promise<void> | null = null;
  private readonly meta: tracking.Meta;
  private readonly user: string;
  private sessionsReady = false;
  /** The database server's clock: change times are reported on sync-link's. */
  private readonly clock = new DbClock(() =>
    this.use(async (db) => Number((await db.rows<{ t: bigint }>(`SELECT DATEDIFF_BIG(millisecond, '19700101', SYSUTCDATETIME()) AS t`))[0]?.t)),
  );
  /** Whether the database allows SNAPSHOT transactions (its setting; sync-link never changes it). */
  private snapshot = false;

  constructor(private readonly settings: MssqlSettings) {
    const parsed = settings.url ? describe(settings.url) : null;
    const host = parsed?.host ?? settings.host;
    const instance = parsed ? parsed.instance : settings.instance;
    const port = parsed ? parsed.port : settings.port;
    const database = parsed?.database ?? settings.database;
    this.user = parsed?.user ?? settings.user;
    this.target = `${host}${instance ? `\\${instance}` : ''}${port ? `:${port}` : ''}/${database}`;
    this.meta = { schema: settings.metaSchema, defaultSchema: 'dbo' };
  }

  private config(): sql.config {
    const s = this.settings;
    const options = {
      encrypt: s.ssl !== 'off',
      trustServerCertificate: s.ssl === 'no-verify',
      appName: 'sync-link',
      useUTC: true,
      enableArithAbort: true,
    };
    const common = { pool: { max: 10, min: 0, idleTimeoutMillis: 30_000 }, connectionTimeout: 10_000, requestTimeout: 120_000 };
    if (s.url) {
      const u = parseUrl(s.url);
      if (u) {
        return {
          server: u.host,
          ...(u.port ? { port: u.port } : {}),
          database: u.database,
          user: u.user,
          password: u.password,
          options: { ...options, ...(u.instance ? { instanceName: u.instance } : {}) },
          ...common,
        };
      }
      // An ADO.NET connection string: its own encryption settings apply.
      const parsed = (sql.ConnectionPool as unknown as { parseConnectionString(s: string): sql.config }).parseConnectionString(s.url);
      return { ...parsed, options: { appName: 'sync-link', useUTC: true, enableArithAbort: true, ...parsed.options }, ...common };
    }
    return {
      server: s.host,
      ...(s.port ? { port: s.port } : {}),
      database: s.database,
      user: s.user,
      password: s.password,
      options: { ...options, ...(s.instance ? { instanceName: s.instance } : {}) },
      ...common,
    };
  }

  async connect(): Promise<void> {
    if (this.pool) return;
    this.connecting ??= this.open()
      .then(() => this.clock.measure().catch(() => undefined))
      .finally(() => (this.connecting = null));
    await this.connecting;
  }

  private async open(): Promise<void> {
    const pool = new sql.ConnectionPool(this.config());
    // A connection that breaks while idle (database restart) must not crash the server; the next use reconnects.
    pool.on('error', () => undefined);
    try {
      await pool.connect();
      const info = (
        await pool.request().query<{ schema: string | null; snapshot: number | null }>(
          'SELECT SCHEMA_NAME() AS [schema], (SELECT snapshot_isolation_state FROM sys.databases WHERE database_id = DB_ID()) AS snapshot',
        )
      ).recordset[0];
      this.meta.defaultSchema = info?.schema ?? 'dbo';
      this.snapshot = info?.snapshot === 1;
      this.pool = pool;
    } catch (err) {
      await pool.close().catch(() => undefined);
      throw await this.explainLogin(err);
    }
  }

  /**
   * SQL Server answers a missing database like a wrong password ("Login failed"): signing in to
   * master with the same credentials tells which one it is.
   */
  private async explainLogin(err: unknown): Promise<DialectError> {
    const e = err as { code?: string };
    if (e.code !== 'ELOGIN' || this.settings.url) return this.explain(err);
    const config = this.config();
    if ((config.database ?? '').toLowerCase() === 'master') return this.explain(err);
    const probe = new sql.ConnectionPool({ ...config, database: 'master', pool: { max: 1, min: 0 } });
    probe.on('error', () => undefined);
    try {
      await probe.connect();
      return new DialectError('db_not_found', `The database of ${this.target} does not exist, or user ${this.user} may not open it: check DB_NAME (${(err as Error).message}).`, { cause: err });
    } catch {
      return this.explain(err);
    } finally {
      await probe.close().catch(() => undefined);
    }
  }

  private explain(err: unknown): DialectError {
    return explain(err, this.target, this.user);
  }

  /** Runs `fn` in a transaction (its errors as they are); commits, or rolls back when `rollback` (read-only work) or on error. */
  private async transaction<T>(
    fn: (db: Db) => Promise<T>,
    { isolation = sql.ISOLATION_LEVEL.READ_COMMITTED, rollback = false, timeout }: { isolation?: number; rollback?: boolean; timeout?: number } = {},
  ): Promise<T> {
    await this.connect();
    const tx = new sql.Transaction(this.pool!);
    try {
      await tx.begin(isolation);
    } catch (err) {
      throw this.explain(err);
    }
    const db = new Db(tx, timeout);
    try {
      // A session setting: once per connection (the pool keeps sessions as they are; without the
      // driver's connection at hand, every time).
      const connection = (tx as unknown as { _acquiredConnection?: object })._acquiredConnection;
      if (!connection || !lockTimeoutSet.has(connection)) {
        await db.run(`SET LOCK_TIMEOUT ${LOCK_TIMEOUT_MS}`);
        if (connection) lockTimeoutSet.add(connection);
      }
      const result = await fn(db);
      if (rollback) await tx.rollback();
      else await tx.commit();
      return result;
    } catch (err) {
      await tx.rollback().catch(() => undefined);
      throw err;
    }
  }

  /** Runs `fn` in a READ COMMITTED transaction. Database errors become DialectError. */
  private async use<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    try {
      return await this.transaction(fn);
    } catch (err) {
      throw err instanceof DialectError ? err : this.explain(err);
    }
  }

  /**
   * Runs a transaction that contains the admin's SQL and is rolled back: SQL errors (syntax,
   * unknown names, types) are the filter's (`code`); anything else is the database's.
   */
  private async readOnly<T>(code: 'filter_invalid' | 'query_invalid', fn: (db: Db) => Promise<T>, isolation = sql.ISOLATION_LEVEL.READ_COMMITTED): Promise<T> {
    try {
      return await this.transaction(fn, { isolation, rollback: true, timeout: ADMIN_TIMEOUT_MS });
    } catch (err) {
      if (err instanceof DialectError) throw err;
      if (isTimeout(err)) throw new DialectError(code, `It ran longer than ${ADMIN_TIMEOUT_MS / 1000} s`, { cause: err });
      if (isSqlError(err)) throw new DialectError(code, messageOf(err), { cause: err });
      throw this.explain(err);
    }
  }

  /** The columns of a table and their types (for reading exact values and comparing keys). */
  private types(db: Db, table: TableRef): Promise<ColumnTypes> {
    return tracking.columnTypes(db, tracking.qualified(tracking.schemaOf(this.meta, table), table.name));
  }

  async ping(): Promise<{ version: string }> {
    try {
      return await this.use(async (db) => {
        const row = (await db.rows<{ v: string; engine: number }>("SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)) AS v, CAST(SERVERPROPERTY('EngineEdition') AS int) AS engine"))[0];
        const v = row?.v ?? '';
        if (row?.engine === 5 || row?.engine === 8) return { version: `Azure SQL ${row.engine === 8 ? 'Managed Instance' : 'Database'} (${v})` };
        const release = RELEASES[Number(v.split('.')[0])];
        return { version: release ? `SQL Server ${release} (${v})` : `SQL Server ${v}` };
      });
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async introspect(): Promise<DbSchema> {
    return this.use(async (db) => {
      const typeName = 'CASE WHEN ty.is_user_defined = 0 THEN ty.name ELSE TYPE_NAME(c.system_type_id) END';
      const tables = await db.rows<TableRow>(
        `SELECT t.object_id AS id, s.name AS [schema], t.name FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id
         WHERE t.is_ms_shipped = 0 AND t.temporal_type <> 1 AND s.name <> @p1 AND t.name NOT LIKE '!_sl!_%' ESCAPE '!'
           AND NOT (s.name = 'dbo' AND t.name = 'sysdiagrams')
         ORDER BY s.name, t.name`,
        values(this.meta.schema),
      );
      const ids = new Set(tables.map((t) => t.id));
      const columns = (
        await db.rows<ColumnRow>(
          `SELECT c.object_id AS tableId, c.name, ${typeName} AS type, c.max_length AS maxLength, c.precision, c.scale, c.is_nullable AS [nullable],
                  c.is_identity AS [identity],
                  CAST(CASE WHEN c.is_computed = 1 OR c.generated_always_type <> 0 OR ty.name = 'timestamp' THEN 1 ELSE 0 END AS bit) AS [generated],
                  dc.definition AS defaultValue
           FROM sys.columns c JOIN sys.types ty ON ty.user_type_id = c.user_type_id
           JOIN sys.tables t ON t.object_id = c.object_id
           LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id
           WHERE t.is_ms_shipped = 0
           ORDER BY c.object_id, c.column_id`,
        )
      ).filter((c) => ids.has(c.tableId));
      const indexes = await db.rows<IndexRow>(
        `SELECT i.object_id AS tableId, i.index_id AS indexId, i.is_primary_key AS [primary], c.name AS [column]
         FROM sys.indexes i
         JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
         JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
         JOIN sys.tables t ON t.object_id = i.object_id
         WHERE t.is_ms_shipped = 0 AND i.is_unique = 1 AND i.has_filter = 0 AND i.is_hypothetical = 0 AND ic.key_ordinal > 0
         ORDER BY i.object_id, i.is_primary_key DESC, i.index_id, ic.key_ordinal`,
      );
      const foreignKeys = await db.rows<ForeignKeyRow>(
        `SELECT fk.parent_object_id AS tableId, fk.object_id AS fkId, pc.name AS [column], SCHEMA_NAME(rt.schema_id) AS refSchema, rt.name AS refTable, rc.name AS refColumn
         FROM sys.foreign_keys fk
         JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
         JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
         JOIN sys.tables rt ON rt.object_id = fkc.referenced_object_id
         JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
         ORDER BY fk.parent_object_id, fk.object_id, fkc.constraint_column_id`,
      );
      return {
        tables: tables.map((t): DbTable => {
          const keys = new Map<number, { primary: boolean; columns: string[] }>();
          for (const i of indexes.filter((x) => x.tableId === t.id)) {
            const k = keys.get(i.indexId) ?? { primary: i.primary, columns: [] };
            k.columns.push(i.column);
            keys.set(i.indexId, k);
          }
          const fks = new Map<number, DbForeignKey>();
          for (const f of foreignKeys.filter((x) => x.tableId === t.id)) {
            const fk = fks.get(f.fkId) ?? { columns: [], refSchema: f.refSchema, refTable: f.refTable, refColumns: [] };
            fk.columns.push(f.column);
            fk.refColumns.push(f.refColumn);
            fks.set(f.fkId, fk);
          }
          const all = [...keys.values()];
          return {
            schema: t.schema,
            name: t.name,
            columns: columns
              .filter((c) => c.tableId === t.id)
              .map((c): DbColumn => {
                const nativeType = mssqlDeclaration(c);
                return {
                  name: c.name,
                  nativeType,
                  type: mssqlLogicalType(nativeType),
                  nullable: c.nullable,
                  default: c.defaultValue === null ? null : unwrap(c.defaultValue),
                  autoIncrement: c.identity,
                  generated: c.generated,
                };
              }),
            primaryKey: all.find((k) => k.primary)?.columns ?? [],
            foreignKeys: [...fks.values()],
            uniqueKeys: all.filter((k) => !k.primary).map((k) => k.columns),
          };
        }),
      };
    });
  }

  async checkFilter(table: TableRef, filter: SqlFilter): Promise<string | null> {
    try {
      await this.readOnly('filter_invalid', async (db) => {
        const p = new Params();
        // Compiling it checks names and types; TOP (0) reads no rows.
        await db.rows(`SELECT TOP (0) 1 AS x FROM ${tableName(table)} WHERE ${p.filter(filter)}`, p);
      });
      return null;
    } catch (err) {
      if (err instanceof DialectError && err.code === 'filter_invalid') return err.message;
      throw err;
    }
  }

  async previewRows({ table, columns, orderBy, filter, limit }: PreviewQuery): Promise<PreviewRows> {
    return this.readOnly('filter_invalid', async (db) => {
      const types = await this.types(db, table);
      const from = tableName(table);
      const p = new Params();
      const where = filter ? ` WHERE ${p.filter(filter)}` : '';
      const order = orderBy.length > 0 ? ` ORDER BY ${orderBy.map(quote).join(', ')}` : '';
      const select = columns.map((c) => `${readExpr(quote(c), columnType(types, c))} AS ${quote(c)}`).join(', ');
      const { rows } = await db.arrays(`SELECT TOP (${Math.trunc(limit)}) ${select} FROM ${from}${where}${order}`, p);
      const matching = Number((await db.arrays(`SELECT COUNT_BIG(*) FROM ${from}${where}`, p)).rows[0]![0]);
      const total = filter ? Number((await db.arrays(`SELECT COUNT_BIG(*) FROM ${from}`)).rows[0]![0]) : matching;
      return { rows, matching, total };
    });
  }

  async runQuery(text: string, limit: number): Promise<QueryResult> {
    const query = text.trim().replace(/;\s*$/, '');
    checkEnclosed(query, 'query_invalid', 'query');
    return this.readOnly('query_invalid', async (db) => {
      // A derived table: only a query fits there (no second statement, no INSERT/UPDATE/DELETE).
      try {
        const { rows, columns } = await db.arrays(`SELECT TOP (${Math.trunc(limit) + 1}) * FROM (\n${query}\n) AS [query]`);
        return { columns, rows: rows.slice(0, limit), truncated: rows.length > limit };
      } catch (err) {
        const n = errno(err);
        if (n === 1033) throw new DialectError('query_invalid', 'Leave out ORDER BY: the query runs as a derived table, where SQL Server does not allow it', { cause: err });
        if (n === 8155 || n === 8156) throw new DialectError('query_invalid', `Every column needs a name of its own (AS ...): ${messageOf(err)}`, { cause: err });
        if ((n === 156 || n === 102 || n === 319) && /^\s*(insert|update|delete|merge|create|drop|alter|truncate|exec|execute|with|declare|set|grant)\b/i.test(query)) {
          throw new DialectError('query_invalid', 'The statement returns no rows: it must be one SELECT that only reads data (no WITH, no EXEC)', { cause: err });
        }
        throw err;
      }
    });
  }

  async snapshotRows({ table, columns, key, after, filter, limit }: SnapshotQuery): Promise<unknown[][]> {
    return this.readOnly('filter_invalid', async (db) => {
      const types = await this.types(db, table);
      const p = new Params();
      const where: string[] = [];
      if (filter) where.push(p.filter(filter));
      if (after) {
        // (k1, k2) > (a1, a2), which T-SQL cannot write: k1 > a1 OR (k1 = a1 AND k2 > a2).
        const typed = after.map((v, i) => p.typed(v, columnType(types, key[i]!)));
        const or = key.map((_, i) => `(${[...key.slice(0, i).map((c, j) => `${quote(c)} = ${typed[j]}`), `${quote(key[i]!)} > ${typed[i]}`].join(' AND ')})`);
        where.push(`(${or.join(' OR ')})`);
      }
      const select = columns.map((c) => `${readExpr(quote(c), columnType(types, c))} AS ${quote(c)}`).join(', ');
      const text =
        `SELECT TOP (${Math.trunc(limit)}) ${select} FROM ${tableName(table)}` +
        (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
        ` ORDER BY ${key.map(quote).join(', ')}`;
      return (await db.arrays(text, p)).rows;
    });
  }

  async readChanges(tables: ChangeQuery[], after: number, limit: number): Promise<RecordedChanges> {
    await this.use((db) => tracking.assignVersions(db, this.meta));
    // One snapshot where the database allows it; otherwise the counter read first bounds what is
    // read: numbering commits whole, so every version up to it is there and stays.
    return this.readOnly(
      'filter_invalid',
      async (db) => {
        const found: RecordedChange[] = [];
        let full = false;
        if (!(await tracking.exists(db, this.meta, '_sl_state'))) return { changes: [], cursor: after, more: false };
        const bound = Number((await db.rows<{ version: bigint }>(`SELECT [version] FROM ${tracking.obj(this.meta, '_sl_state')} WHERE [id] = 1`))[0]?.version ?? after);
        for (const [index, q] of tables.entries()) {
          const track = await tracking.trackOf(db, this.meta, q.table);
          if (!track) continue;
          const types = await this.types(db, q.table);
          const k = q.key.length;
          const p = new Params();
          const from = tableName(q.table);
          const match = q.filter ? `CASE WHEN ${p.filter(q.filter)} THEN 1 ELSE 0 END` : '1';
          // Per change the row by its key (the table's own names, so the filter's stay as written).
          const text =
            `SELECT tr.[_sl_version], tr.[_sl_origin], ${q.key.map((c) => readExpr(`tr.${quote(c)}`, columnType(types, c))).join(', ')}, d.[_sl_match], ${q.columns.map((_, i) => `d.[c${i}]`).join(', ')} ` +
            `FROM (SELECT TOP (${Math.trunc(limit)}) * FROM ${track} WHERE [_sl_version] > ${p.add(after)} AND [_sl_version] <= ${p.add(bound)} ORDER BY [_sl_version]) tr ` +
            `OUTER APPLY (SELECT ${q.columns.map((c, i) => `${readExpr(`${from}.${quote(c)}`, columnType(types, c))} AS [c${i}]`).join(', ')}, ${match} AS [_sl_match] ` +
            `FROM ${from} WHERE ${q.key.map((c) => `${from}.${quote(c)} = tr.${quote(c)}`).join(' AND ')}) d ` +
            `ORDER BY tr.[_sl_version]`;
          let rows: unknown[][];
          try {
            rows = (await db.arrays(text, p)).rows;
          } catch (err) {
            // Changed by a repair meanwhile: the table's new sinceVersion makes devices load it again.
            if (tracking.missingTable(err) || errno(err) === 3961) continue;
            throw err;
          }
          if (rows.length === limit) full = true;
          for (const r of rows) {
            const matches = r[2 + k] !== null && Number(r[2 + k]) === 1;
            found.push({ table: index, version: Number(r[0]), origin: (r[1] as string | null) ?? null, key: r.slice(2, 2 + k), row: matches ? r.slice(3 + k) : null });
          }
        }
        found.sort((a, b) => a.version - b.version);
        const changes = found.slice(0, limit);
        return { changes, cursor: changes.at(-1)?.version ?? after, more: found.length > limit || full };
      },
      this.snapshot ? sql.ISOLATION_LEVEL.SNAPSHOT : sql.ISOLATION_LEVEL.READ_COMMITTED,
    );
  }

  async session<T>(origin: string | null, work: (session: WriteSession) => Promise<T>): Promise<T> {
    await this.clock.refresh();
    if (!this.sessionsReady) {
      await this.use((db) => prepareSessions(db, this.meta));
      this.sessionsReady = true;
    }
    // A change refused in a way that ends the transaction: again from the start, that change refused at once.
    const refused = new Map<number, DialectError>();
    for (;;) {
      try {
        return await this.use((db) => runSession(db, this.meta, origin, (session) => work(this.clock.session(session)), (err) => this.explain(err), refused));
      } catch (err) {
        if (!(err instanceof TransactionLost)) throw err;
        if (refused.has(err.index) || refused.size >= 100) throw err.refusal;
        refused.set(err.index, err.refusal);
      }
    }
  }

  async changedSince(after: number): Promise<ChangeSummary> {
    // Numbered and read in one transaction: what it numbered is visible to itself.
    return this.use(async (db) => {
      await tracking.assignVersions(db, this.meta);
      return tracking.changedSince(db, this.meta, after);
    });
  }

  async trackingStatus(): Promise<TrackingInfo> {
    await this.clock.refresh();
    const info = await this.use(async (db) => {
      await tracking.assignVersions(db, this.meta);
      return tracking.trackingStatus(db, this.meta);
    });
    return this.clock.status(info);
  }

  async installTracking(table: TableRef): Promise<void> {
    await this.use((db) => tracking.installTracking(db, this.meta, table));
  }

  async uninstallTracking(table: TableRef): Promise<void> {
    await this.use((db) => tracking.uninstallTracking(db, this.meta, table));
  }

  async pruneDeleted(upTo: number): Promise<number> {
    return this.use((db) => tracking.pruneDeleted(db, this.meta, upTo));
  }

  async removeTracking(): Promise<void> {
    await this.use((db) => tracking.removeTracking(db, this.meta));
    this.sessionsReady = false;
  }

  async close(): Promise<void> {
    const pool = this.pool;
    this.pool = null;
    this.sessionsReady = false;
    await pool?.close().catch(() => undefined);
  }
}

/** A default as SQL Server keeps it, without the parentheses around it: "((0))" is 0, "(getdate())" getdate(). */
function unwrap(definition: string): string {
  let d = definition.trim();
  for (;;) {
    if (!d.startsWith('(') || !d.endsWith(')')) return d;
    // Only parentheses around the whole text: "(a)+(b)" stays.
    let depth = 0;
    let whole = true;
    for (let i = 0; i < d.length; i++) {
      if (d[i] === '(') depth++;
      else if (d[i] === ')') depth--;
      if (depth === 0 && i < d.length - 1) {
        whole = false;
        break;
      }
    }
    if (!whole) return d;
    d = d.slice(1, -1).trim();
  }
}

/** The parts of an mssql:// (or sqlserver://) URL; null for anything else (an ADO.NET connection string). */
function parseUrl(url: string): { host: string; port: number | null; instance: string | null; database: string; user: string; password: string } | null {
  if (!/^(mssql|sqlserver):\/\//i.test(url.trim())) return null;
  try {
    const u = new URL(url.trim());
    const [host = '', instance] = decodeURIComponent(u.hostname).split('\\');
    return {
      host,
      port: u.port ? Number(u.port) : null,
      instance: instance ?? null,
      database: decodeURIComponent(u.pathname.replace(/^\//, '')),
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
    };
  } catch {
    return null;
  }
}

/** Server, database and user of a URL or an ADO.NET connection string (Server=host\\instance,port;...), for messages: never the password. */
function describe(url: string): { host: string; port: number | null; instance: string | null; database: string; user: string } {
  const u = parseUrl(url);
  if (u) return u;
  const parts = new Map(
    url
      .split(';')
      .map((p) => p.split('='))
      .filter((p) => p.length >= 2)
      .map(([k, ...v]) => [k!.trim().toLowerCase(), v.join('=').trim()] as const),
  );
  const server = (parts.get('server') ?? parts.get('data source') ?? parts.get('address') ?? '').replace(/^tcp:/i, '');
  const [hostPart = '', port] = server.split(',');
  const [host = '', instance] = hostPart.split('\\');
  return {
    host,
    port: port ? Number(port) : null,
    instance: instance ?? null,
    database: parts.get('database') ?? parts.get('initial catalog') ?? '',
    user: parts.get('user id') ?? parts.get('uid') ?? parts.get('user') ?? '',
  };
}
