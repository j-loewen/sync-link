import mysql, { type ExecuteValues, type FieldPacket, type Pool, type PoolConnection, type RowDataPacket, type TypeCast } from 'mysql2/promise';
import type { DbColumn, DbForeignKey, DbSchema, DbTable, TrackingInfo } from '@sync-link/protocol';
import {
  DialectError,
  type ChangeQuery,
  type ChangeSummary,
  type Dialect,
  type MysqlSettings,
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
import { errno, explain, isSqlError, Params, quote, tableName, TIMEOUT_ERRORS } from './sql';
import * as tracking from './tracking';
import { mysqlLogicalType } from './types';
import { DbClock } from '../clock';
import { prepareSessions, runSession } from './write';

/** How long the admin's queries (previews, filter checks, the user source) may run. */
const ADMIN_TIMEOUT_SECONDS = 30;

/**
 * Values as the server wants them: BIGINT as bigint, DECIMAL as text, dates and datetimes as text
 * (the driver would make local-time Dates of them), TIMESTAMP in UTC ISO 8601 (sync-link's
 * connections use UTC), JSON as text, BIT(1) as 0/1. Zero dates ("0000-00-00") are null.
 */
const typeCast: TypeCast = (field, next) => {
  const v = next();
  if (v === null || v === undefined) return null;
  switch (field.type) {
    case 'LONGLONG':
      return typeof v === 'bigint' ? v : BigInt(String(v));
    case 'DATE':
    case 'NEWDATE':
    case 'DATETIME':
    case 'DATETIME2':
      return /^0000-00-00/.test(String(v)) ? null : v;
    case 'TIMESTAMP':
    case 'TIMESTAMP2':
      return /^0000-00-00/.test(String(v)) ? null : `${String(v).replace(' ', 'T')}Z`;
    case 'BIT':
      return field.length === 1 && Buffer.isBuffer(v) ? (v[0] ? 1 : 0) : v;
  }
  return v;
};

interface ColumnRow {
  table_name: string;
  name: string;
  type: string;
  nullable: string;
  default_value: string | null;
  extra: string;
}
interface IndexRow {
  table_name: string;
  index_name: string;
  column_name: string | null;
  sub_part: unknown;
}
interface ForeignKeyRow {
  table_name: string;
  constraint_name: string;
  column_name: string;
  ref_schema: string;
  ref_table: string;
  ref_column: string;
}

/**
 * MySQL (8.0+) and MariaDB (10.6+) target database. sync-link's tables live in the target
 * database (or DB_META_SCHEMA); everything else is only read and written like any other
 * application does. The server's version decides the few differences (statement timeouts).
 */
export class MysqlDialect implements Dialect {
  readonly type = 'mysql';
  readonly target: string;
  private pool: Pool | null = null;
  private readonly meta: tracking.Meta;
  private readonly user: string;
  private product = 'MySQL';
  private mariadb = false;
  private sessionsReady = false;
  /** The database server's clock: change times are reported on sync-link's. */
  private readonly clock = new DbClock(() =>
    this.use(async (db) => Number(((await db.query<RowDataPacket[]>('SELECT CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS CHAR) AS t'))[0][0] as { t: string } | undefined)?.t)),
  );
  /** Connections that have sync-link's session settings. */
  private readonly prepared = new WeakSet<object>();

  constructor(private readonly settings: MysqlSettings) {
    const parsed = settings.url ? parseUrl(settings.url) : null;
    const host = parsed?.host ?? settings.host;
    const port = parsed?.port ?? settings.port;
    const database = parsed?.database ?? settings.database;
    this.user = parsed?.user ?? settings.user;
    this.target = `${host}:${port}/${database}`;
    const metaDb = settings.metaSchema?.trim() || database;
    this.meta = { db: metaDb, target: database, separate: metaDb !== database };
  }

  async connect(): Promise<void> {
    if (this.pool) return;
    const s = this.settings;
    const pool = mysql.createPool({
      ...(s.url ? { uri: s.url } : { host: s.host, port: s.port, database: s.database, user: s.user, password: s.password }),
      ...(s.ssl !== 'off' && { ssl: { rejectUnauthorized: s.ssl === 'on' } }),
      // MySQL 8's default sign-in sends the password encrypted with the server's key; without TLS
      // the driver has to fetch that key first (with TLS off, everything on the wire is readable anyway).
      allowPublicKeyRetrieval: s.ssl === 'off',
      connectionLimit: 10,
      maxIdle: 10,
      idleTimeout: 30_000,
      connectTimeout: 10_000,
      enableKeepAlive: true,
      charset: 'utf8mb4',
      supportBigNumbers: true,
      bigNumberStrings: true,
      dateStrings: true,
      jsonStrings: true,
      typeCast,
      maxPreparedStatements: 256,
    });
    try {
      const db = await pool.getConnection();
      try {
        const version = String(((await db.query<RowDataPacket[]>('SELECT VERSION() AS v'))[0][0] as { v: string }).v);
        this.mariadb = /mariadb/i.test(version);
        this.product = this.mariadb ? 'MariaDB' : 'MySQL';
      } finally {
        db.release();
      }
      this.pool = pool;
    } catch (err) {
      await pool.end().catch(() => undefined);
      throw this.explain(err);
    }
    await this.clock.measure().catch(() => undefined);
  }

  private explain(err: unknown): DialectError {
    return explain(err, this.target, this.user, this.product);
  }

  /** Runs `fn` on a pooled connection with sync-link's session settings. Database errors become DialectError. */
  private async use<T>(fn: (db: PoolConnection) => Promise<T>): Promise<T> {
    await this.connect();
    let db: PoolConnection;
    try {
      db = await this.pool!.getConnection();
    } catch (err) {
      throw this.explain(err);
    }
    let broken = false;
    try {
      const raw = (db as unknown as { connection: object }).connection;
      if (!this.prepared.has(raw)) {
        // Settings of sync-link's own connections; the database's settings stay as they are.
        await db.query(
          `SET SESSION time_zone = '+00:00', innodb_lock_wait_timeout = 10, lock_wait_timeout = 30, ` +
            `sql_mode = IF(FIND_IN_SET('STRICT_ALL_TABLES', @@SESSION.sql_mode), @@SESSION.sql_mode, CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'STRICT_ALL_TABLES'))`,
        );
        this.prepared.add(raw);
      }
      return await fn(db);
    } catch (err) {
      broken = (err as { fatal?: boolean }).fatal === true || (!(err instanceof DialectError) && errno(err) === undefined);
      throw err instanceof DialectError ? err : this.explain(err);
    } finally {
      if (broken) db.destroy();
      else db.release();
    }
  }

  private async setTimeout(db: PoolConnection, on: boolean) {
    if (this.mariadb) await db.query(`SET SESSION max_statement_time = ${on ? ADMIN_TIMEOUT_SECONDS : 0}`);
    else await db.query(`SET SESSION max_execution_time = ${on ? ADMIN_TIMEOUT_SECONDS * 1000 : 0}`);
  }

  /**
   * Runs a read-only transaction that contains the admin's SQL: SQL errors (syntax, unknown
   * names, placeholders, writes) are the filter's (`code`); anything else is the database's.
   */
  private readOnly<T>(code: 'filter_invalid' | 'query_invalid', fn: (db: PoolConnection) => Promise<T>, consistent = false): Promise<T> {
    return this.use(async (db) => {
      await this.setTimeout(db, true);
      try {
        if (consistent) {
          await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
          await db.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
        } else await db.query('START TRANSACTION READ ONLY');
        try {
          const result = await fn(db);
          await db.query('COMMIT');
          return result;
        } catch (err) {
          await db.query('ROLLBACK').catch(() => undefined);
          if (err instanceof DialectError) throw err;
          const n = errno(err);
          if (n !== undefined && TIMEOUT_ERRORS.has(n)) throw new DialectError(code, `It ran longer than ${ADMIN_TIMEOUT_SECONDS} s`, { cause: err });
          if (isSqlError(err)) throw new DialectError(code, (err as Error).message, { cause: err });
          throw err;
        }
      } finally {
        await this.setTimeout(db, false);
      }
    });
  }

  /** One statement, prepared (the server binds the values and refuses a second statement); rows as arrays. */
  private async select(db: PoolConnection, sql: string, values: unknown[] = []): Promise<{ rows: unknown[][]; fields: FieldPacket[] }> {
    const [rows, fields] = await db.execute<RowDataPacket[]>({ sql, rowsAsArray: true }, values as ExecuteValues[]);
    return { rows: rows as unknown as unknown[][], fields };
  }

  async ping(): Promise<{ version: string }> {
    try {
      return await this.use(async (db) => {
        const v = String(((await db.query<RowDataPacket[]>('SELECT VERSION() AS v'))[0][0] as { v: string }).v);
        return { version: `${this.product} ${v.replace(/-.*$/, '')}` };
      });
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async introspect(): Promise<DbSchema> {
    return this.use(async (db) => {
      const database = this.meta.target;
      const q = async <T>(sql: string) => (await db.execute<RowDataPacket[]>(sql, [database]))[0] as T[];
      // Sorted here: information_schema's collation differs between MySQL and MariaDB.
      const tables = (
        await q<{ name: string }>(
          `SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' AND TABLE_NAME NOT LIKE '!_sl!_%' ESCAPE '!'`,
        )
      ).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const columns = await q<ColumnRow>(
        `SELECT TABLE_NAME AS table_name, COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS default_value, EXTRA AS extra
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION`,
      );
      const indexes = await q<IndexRow>(
        `SELECT TABLE_NAME AS table_name, INDEX_NAME AS index_name, COLUMN_NAME AS column_name, SUB_PART AS sub_part
         FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND NON_UNIQUE = 0 ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
      );
      const foreignKeys = await q<ForeignKeyRow>(
        `SELECT TABLE_NAME AS table_name, CONSTRAINT_NAME AS constraint_name, COLUMN_NAME AS column_name, REFERENCED_TABLE_SCHEMA AS ref_schema,
                REFERENCED_TABLE_NAME AS ref_table, REFERENCED_COLUMN_NAME AS ref_column
         FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
      );
      // Unique indexes on whole columns (not on prefixes or expressions), the primary key first.
      const uniques = new Map<string, Map<string, string[] | null>>();
      for (const i of indexes) {
        const byTable = uniques.get(i.table_name) ?? new Map<string, string[] | null>();
        uniques.set(i.table_name, byTable);
        const cols = byTable.has(i.index_name) ? byTable.get(i.index_name)! : [];
        byTable.set(i.index_name, cols === null || i.column_name === null || i.sub_part !== null ? null : [...cols, i.column_name]);
      }
      return {
        tables: tables.map((t): DbTable => {
          const keys = uniques.get(t.name) ?? new Map<string, string[] | null>();
          const fks = new Map<string, DbForeignKey>();
          for (const f of foreignKeys.filter((x) => x.table_name === t.name)) {
            const fk = fks.get(f.constraint_name) ?? { columns: [], refSchema: f.ref_schema === database ? null : f.ref_schema, refTable: f.ref_table, refColumns: [] };
            fk.columns.push(f.column_name);
            fk.refColumns.push(f.ref_column);
            fks.set(f.constraint_name, fk);
          }
          return {
            schema: null,
            name: t.name,
            columns: columns
              .filter((c) => c.table_name === t.name)
              .map(
                (c): DbColumn => ({
                  name: c.name,
                  nativeType: c.type,
                  type: mysqlLogicalType(c.type),
                  nullable: c.nullable === 'YES',
                  // MariaDB writes "no default" of a nullable column as the text NULL (literals are quoted there).
                  default: this.mariadb && c.default_value === 'NULL' ? null : c.default_value,
                  autoIncrement: /auto_increment/i.test(c.extra),
                  generated: /\b(VIRTUAL|STORED|PERSISTENT) GENERATED\b/i.test(c.extra),
                }),
              ),
            primaryKey: keys.get('PRIMARY') ?? [],
            foreignKeys: [...fks.values()],
            uniqueKeys: [...keys.entries()].filter(([name, cols]) => name !== 'PRIMARY' && cols !== null).map(([, cols]) => cols!),
          };
        }),
      };
    });
  }

  async checkFilter(table: TableRef, filter: SqlFilter): Promise<string | null> {
    try {
      await this.readOnly('filter_invalid', async (db) => {
        const p = new Params();
        // Preparing it checks names; LIMIT 0 reads no rows.
        await this.select(db, `SELECT 1 FROM ${tableName(table)} WHERE ${p.filter(filter)} LIMIT 0`, p.values);
      });
      return null;
    } catch (err) {
      if (err instanceof DialectError && err.code === 'filter_invalid') return err.message;
      throw err;
    }
  }

  async previewRows({ table, columns, orderBy, filter, limit }: PreviewQuery): Promise<PreviewRows> {
    return this.readOnly('filter_invalid', async (db) => {
      const from = tableName(table);
      const p = new Params();
      const where = filter ? ` WHERE ${p.filter(filter)}` : '';
      const order = orderBy.length > 0 ? ` ORDER BY ${orderBy.map(quote).join(', ')}` : '';
      const { rows } = await this.select(db, `SELECT ${columns.map(quote).join(', ')} FROM ${from}${where}${order} LIMIT ${Math.trunc(limit)}`, p.values);
      const matching = Number((await this.select(db, `SELECT COUNT(*) FROM ${from}${where}`, p.values)).rows[0]![0]);
      const total = filter ? Number((await this.select(db, `SELECT COUNT(*) FROM ${from}`)).rows[0]![0]) : matching;
      return { rows, matching, total };
    });
  }

  async runQuery(sql: string, limit: number): Promise<QueryResult> {
    const text = sql.trim().replace(/;\s*$/, '');
    return this.readOnly('query_invalid', async (db) => {
      // A derived table: only a query fits there (no second statement, no INSERT/UPDATE/DELETE).
      try {
        const { rows, fields } = await this.select(db, `SELECT * FROM (\n${text}\n) AS \`query\` LIMIT ${Math.trunc(limit) + 1}`);
        return { columns: fields.map((f) => f.name), rows: rows.slice(0, limit), truncated: rows.length > limit };
      } catch (err) {
        if (errno(err) === 1064 && /^\s*(insert|update|delete|replace|create|drop|alter|truncate|call|set|do|lock|grant)\b/i.test(text)) {
          throw new DialectError('query_invalid', 'The statement returns no rows: it must be a SELECT that only reads data', { cause: err });
        }
        throw err;
      }
    });
  }

  async snapshotRows({ table, columns, key, after, filter, limit }: SnapshotQuery): Promise<unknown[][]> {
    return this.readOnly('filter_invalid', async (db) => {
      const p = new Params();
      const where = [filter ? p.filter(filter) : null, after ? `(${key.map(quote).join(', ')}) > (${after.map((v) => p.add(v)).join(', ')})` : null].filter((w) => w !== null);
      const sql =
        `SELECT ${columns.map(quote).join(', ')} FROM ${tableName(table)}` +
        (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
        ` ORDER BY ${key.map(quote).join(', ')} LIMIT ${Math.trunc(limit)}`;
      return (await this.select(db, sql, p.values)).rows;
    });
  }

  async readChanges(tables: ChangeQuery[], after: number, limit: number): Promise<RecordedChanges> {
    await this.use((db) => tracking.assignVersions(db, this.meta));
    // One snapshot for all tables: the changes and the rows as they are now fit together.
    return this.readOnly(
      'filter_invalid',
      async (db) => {
        const found: RecordedChange[] = [];
        let full = false;
        for (const [index, q] of tables.entries()) {
          const track = await tracking.trackOf(db, this.meta, q.table);
          if (!track) continue;
          const k = q.key.length;
          const p = new Params();
          const match = q.filter ? `CASE WHEN ${p.filter(q.filter)} THEN 1 ELSE 0 END` : '1';
          // The filter runs on the table alone (a derived table), so its column names stay unambiguous.
          const sql =
            `SELECT tr.\`_sl_version\`, tr.\`_sl_origin\`, ${q.key.map((c) => `tr.${quote(c)}`).join(', ')}, d.\`_sl_match\`, ${q.columns.map((_, i) => `d.\`c${i}\``).join(', ')} ` +
            `FROM ${track} tr LEFT JOIN (SELECT ${q.columns.map((c, i) => `${quote(c)} AS \`c${i}\``).join(', ')}, ` +
            `${q.key.map((c, i) => `${quote(c)} AS \`k${i}\``).join(', ')}, ${match} AS \`_sl_match\` FROM ${tableName(q.table)}) d ` +
            `ON ${q.key.map((c, i) => `d.\`k${i}\` = tr.${quote(c)}`).join(' AND ')} ` +
            `WHERE tr.\`_sl_version\` > ${p.add(after)} ORDER BY tr.\`_sl_version\` LIMIT ${Math.trunc(limit)}`;
          let rows: unknown[][];
          try {
            rows = (await this.select(db, sql, p.values)).rows;
          } catch (err) {
            // Dropped by a repair meanwhile: the table's new sinceVersion makes devices load it again.
            if (tracking.missingTable(err)) continue;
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
      true,
    );
  }

  async session<T>(origin: string | null, work: (session: WriteSession) => Promise<T>): Promise<T> {
    await this.clock.refresh();
    return this.use(async (db) => {
      if (!this.sessionsReady) {
        await prepareSessions(db, this.meta, (err) => this.explain(err));
        this.sessionsReady = true;
      }
      return runSession(db, this.meta, origin, (session) => work(this.clock.session(session)), (err) => this.explain(err));
    });
  }

  async changedSince(after: number): Promise<ChangeSummary> {
    return this.use((db) => tracking.changedSince(db, this.meta, after));
  }

  async trackingStatus(): Promise<TrackingInfo> {
    await this.clock.refresh();
    return this.clock.status(await this.use((db) => tracking.trackingStatus(db, this.meta)));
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
    await pool?.end().catch(() => undefined);
  }
}

/** Host, port, database and user of a mysql:// URL, for messages (never the password). */
function parseUrl(url: string): { host: string; port: number; database: string; user: string } | null {
  try {
    const u = new URL(url);
    return { host: u.hostname, port: Number(u.port || 3306), database: decodeURIComponent(u.pathname.replace(/^\//, '')), user: decodeURIComponent(u.username) };
  } catch {
    return null;
  }
}
