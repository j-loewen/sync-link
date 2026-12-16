import pg from 'pg';
import type { DbColumn, DbForeignKey, DbSchema, DbTable, TrackingInfo } from '@sync-link/protocol';
import {
  DialectError,
  type ChangeQuery,
  type ChangeSummary,
  type Dialect,
  type PostgresSettings,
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
import { explain, isSqlError, Params, query, quote, tableName } from './sql';
import * as tracking from './tracking';
import { postgresLogicalType } from './types';
import { DbClock } from '../clock';
import { prepareSessions, runSession } from './write';

/** How long the admin's queries (previews, filter checks, the user source) may run. */
const ADMIN_STATEMENT_TIMEOUT = '30s';

/**
 * Values as the server wants them: dates and timestamps as text (the driver would make local-time
 * Dates of them), timestamptz in UTC ISO 8601, int8 as bigint, json as text.
 */
const typeParsers = {
  getTypeParser(oid: number, format?: string): (value: string) => unknown {
    switch (oid) {
      case 20: // int8
        return (v) => BigInt(v);
      case 1082: // date
      case 1083: // time
      case 1114: // timestamp
      case 1266: // timetz
      case 1186: // interval
      case 114: // json
      case 3802: // jsonb
        return (v) => v;
      case 1184: // timestamptz (the session's time zone is UTC)
        return (v) => v.replace(' ', 'T').replace(/\+00(:00)?$/, 'Z');
      default:
        return pg.types.getTypeParser(oid, format as 'text');
    }
  },
};

interface TableRow {
  oid: number;
  schema: string;
  name: string;
}
interface ColumnRow {
  table_oid: number;
  name: string;
  native_type: string;
  base_type: string;
  type_kind: string;
  not_null: boolean;
  default_value: string | null;
  identity: string;
  generated: string;
}
interface KeyRow {
  table_oid: number;
  columns: string[];
}
interface ForeignKeyRow {
  table_oid: number;
  columns: string[];
  ref_schema: string;
  ref_table: string;
  ref_columns: string[];
}

/**
 * PostgreSQL target database. sync-link's objects live in their own schema (DB_META_SCHEMA);
 * everything else is only read and written like any other application does.
 */
export class PostgresDialect implements Dialect {
  readonly type = 'postgres';
  readonly target: string;
  private pool: pg.Pool | null = null;
  private readonly meta: tracking.Meta;
  private readonly user: string;
  private sessionsReady = false;
  /** The database server's clock: change times are reported on sync-link's. */
  private readonly clock = new DbClock(() => this.use(async (db) => Number((await db.query<{ t: string }>('SELECT (extract(epoch FROM clock_timestamp()) * 1000)::text AS t')).rows[0]?.t)));

  constructor(private readonly settings: PostgresSettings) {
    this.meta = { schema: settings.metaSchema };
    const parsed = settings.url ? parseUrl(settings.url) : null;
    const host = parsed?.host ?? settings.host;
    const port = parsed?.port ?? settings.port;
    const database = parsed?.database ?? settings.database;
    this.user = parsed?.user ?? settings.user;
    this.target = `${host}:${port}/${database}`;
  }

  async connect(): Promise<void> {
    if (this.pool) return;
    const s = this.settings;
    const ssl = s.ssl === 'off' ? undefined : s.ssl === 'no-verify' ? { rejectUnauthorized: false } : {};
    const pool = new pg.Pool({
      ...(s.url ? { connectionString: s.url } : { host: s.host, port: s.port, database: s.database, user: s.user, password: s.password }),
      ...(ssl && { ssl }),
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      application_name: 'sync-link',
      // Settings of sync-link's own connections; the database's settings stay as they are.
      options: '-c TimeZone=UTC -c DateStyle=ISO',
      types: typeParsers,
    });
    // An idle connection that breaks (database restart) must not crash the server; the next use reconnects.
    pool.on('error', () => undefined);
    try {
      const client = await pool.connect();
      try {
        await client.query('SELECT 1');
      } finally {
        client.release();
      }
      this.pool = pool;
    } catch (err) {
      await pool.end().catch(() => undefined);
      throw this.explain(err);
    }
    await this.clock.measure().catch(() => undefined);
  }

  private explain(err: unknown): DialectError {
    return explain(err, this.target, this.user);
  }

  /** Runs `fn` on a pooled connection. Database errors become DialectError. */
  private async use<T>(fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
    await this.connect();
    let client: pg.PoolClient;
    try {
      client = await this.pool!.connect();
    } catch (err) {
      throw this.explain(err);
    }
    let broken = false;
    try {
      return await fn(client);
    } catch (err) {
      broken = !(err instanceof DialectError) && (err as { code?: string }).code === undefined;
      throw err instanceof DialectError ? err : this.explain(err);
    } finally {
      client.release(broken);
    }
  }

  /**
   * Runs a read-only transaction that contains the admin's SQL: SQL errors (syntax, unknown
   * names, placeholders, writes) are the filter's (`code`); anything else is the database's.
   */
  private readOnly<T>(code: 'filter_invalid' | 'query_invalid', fn: (db: pg.PoolClient) => Promise<T>, isolation = ''): Promise<T> {
    return this.use(async (db) => {
      await db.query(`BEGIN${isolation} READ ONLY`);
      try {
        await db.query(`SET LOCAL statement_timeout = '${ADMIN_STATEMENT_TIMEOUT}'`);
        const result = await fn(db);
        await db.query('COMMIT');
        return result;
      } catch (err) {
        await db.query('ROLLBACK').catch(() => undefined);
        if (err instanceof DialectError) throw err;
        if (isSqlError(err)) throw new DialectError(code, (err as Error).message, { cause: err });
        if ((err as { code?: string }).code === '57014') throw new DialectError(code, `It ran longer than ${ADMIN_STATEMENT_TIMEOUT}`, { cause: err });
        throw err;
      }
    });
  }

  async ping(): Promise<{ version: string }> {
    try {
      return await this.use(async (db) => {
        const { rows } = await db.query<{ v: string }>("SELECT current_setting('server_version') AS v");
        return { version: `PostgreSQL ${rows[0]?.v.replace(/\s.*$/, '') ?? ''}` };
      });
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async introspect(): Promise<DbSchema> {
    return this.use(async (db) => {
      // Tables of every schema except the system's and sync-link's own; partitions belong to their parent.
      const tables = (
        await db.query<TableRow>(
          `SELECT c.oid::int AS oid, n.nspname AS schema, c.relname AS name
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition
             AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'
             AND n.nspname <> $1 AND c.relname NOT LIKE '\\_sl\\_%'
           ORDER BY n.nspname, c.relname`,
          [this.meta.schema],
        )
      ).rows;
      const oids = tables.map((t) => t.oid);
      const columns = (
        await db.query<ColumnRow>(
          `SELECT a.attrelid::int AS table_oid, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS native_type,
                  CASE WHEN t.typtype = 'd' THEN format_type(t.typbasetype, t.typtypmod) ELSE format_type(a.atttypid, a.atttypmod) END AS base_type,
                  CASE WHEN t.typtype = 'd' THEN bt.typtype ELSE t.typtype END AS type_kind,
                  a.attnotnull AS not_null, pg_get_expr(d.adbin, d.adrelid) AS default_value, a.attidentity AS identity, a.attgenerated AS generated
           FROM pg_attribute a
           JOIN pg_type t ON t.oid = a.atttypid
           LEFT JOIN pg_type bt ON bt.oid = t.typbasetype
           LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
           WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
           ORDER BY a.attrelid, a.attnum`,
          [oids],
        )
      ).rows;
      const keys = (
        await db.query<KeyRow & { primary: boolean }>(
          `SELECT i.indrelid::int AS table_oid, i.indisprimary AS primary,
                  array(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum ORDER BY k.ord) AS columns
           FROM pg_index i
           WHERE i.indrelid = ANY($1::oid[]) AND i.indisunique AND i.indpred IS NULL AND i.indexprs IS NULL
           ORDER BY i.indrelid, i.indisprimary DESC, i.indexrelid`,
          [oids],
        )
      ).rows;
      const foreignKeys = (
        await db.query<ForeignKeyRow>(
          `SELECT c.conrelid::int AS table_oid, rn.nspname AS ref_schema, r.relname AS ref_table,
                  array(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum ORDER BY k.ord) AS columns,
                  array(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum ORDER BY k.ord) AS ref_columns
           FROM pg_constraint c JOIN pg_class r ON r.oid = c.confrelid JOIN pg_namespace rn ON rn.oid = r.relnamespace
           WHERE c.contype = 'f' AND c.conrelid = ANY($1::oid[])
           ORDER BY c.conrelid, c.conname`,
          [oids],
        )
      ).rows;
      return {
        tables: tables.map((t): DbTable => {
          const primary = keys.find((k) => k.table_oid === t.oid && k.primary);
          return {
            schema: t.schema,
            name: t.name,
            columns: columns
              .filter((c) => c.table_oid === t.oid)
              .map(
                (c): DbColumn => ({
                  name: c.name,
                  nativeType: c.native_type,
                  type: postgresLogicalType(c.base_type, c.type_kind),
                  nullable: !c.not_null,
                  default: c.default_value,
                  // Identity columns and serials (a sequence's nextval as default).
                  autoIncrement: c.identity !== '' || /^nextval\(/i.test(c.default_value ?? ''),
                  generated: c.generated !== '',
                }),
              ),
            primaryKey: primary?.columns ?? [],
            foreignKeys: foreignKeys
              .filter((f) => f.table_oid === t.oid)
              .map((f): DbForeignKey => ({ columns: f.columns, refSchema: f.ref_schema, refTable: f.ref_table, refColumns: f.ref_columns })),
            uniqueKeys: keys.filter((k) => k.table_oid === t.oid && !k.primary).map((k) => k.columns),
          };
        }),
      };
    });
  }

  async checkFilter(table: TableRef, filter: SqlFilter): Promise<string | null> {
    try {
      await this.readOnly('filter_invalid', async (db) => {
        const p = new Params();
        // Runs it (LIMIT 0 reads no rows): planning checks names and types.
        await db.query(query(`SELECT 1 FROM ${tableName(table)} WHERE ${p.filter(filter)} LIMIT 0`, p.values));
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
      const values = [...p.values];
      const rows = (await db.query(query(`SELECT ${columns.map(quote).join(', ')} FROM ${from}${where}${order} LIMIT ${p.add(limit)}`, p.values, 'array'))).rows as unknown[][];
      const matching = Number((await db.query(query(`SELECT count(*) FROM ${from}${where}`, values, 'array'))).rows[0][0]);
      const total = filter ? Number((await db.query(query(`SELECT count(*) FROM ${from}`, [], 'array'))).rows[0][0]) : matching;
      return { rows, matching, total };
    });
  }

  async runQuery(sql: string, limit: number): Promise<QueryResult> {
    const text = sql.trim().replace(/;\s*$/, '');
    return this.readOnly('query_invalid', async (db) => {
      // A subquery: only a query fits there (no second statement, no INSERT/UPDATE/DELETE ... RETURNING).
      let result: pg.QueryResult;
      try {
        result = await db.query(query(`SELECT * FROM (\n${text}\n) AS "query" LIMIT ${limit + 1}`, [], 'array'));
      } catch (err) {
        if ((err as { code?: string }).code === '42601' && /^\s*(insert|update|delete|merge|create|drop|alter|truncate|with)\b/i.test(text)) {
          throw new DialectError('query_invalid', 'The statement returns no rows: it must be a SELECT that only reads data', { cause: err });
        }
        throw err;
      }
      const rows = result.rows as unknown[][];
      return { columns: result.fields.map((f) => f.name), rows: rows.slice(0, limit), truncated: rows.length > limit };
    });
  }

  async snapshotRows({ table, columns, key, after, filter, limit }: SnapshotQuery): Promise<unknown[][]> {
    return this.readOnly('filter_invalid', async (db) => {
      const p = new Params();
      const where = [filter ? p.filter(filter) : null, after ? `(${key.map(quote).join(', ')}) > (${after.map((v) => p.add(v)).join(', ')})` : null].filter((w) => w !== null);
      const sql =
        `SELECT ${columns.map(quote).join(', ')} FROM ${tableName(table)}` +
        (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
        ` ORDER BY ${key.map(quote).join(', ')} LIMIT ${p.add(limit)}`;
      return (await db.query(query(sql, p.values, 'array'))).rows as unknown[][];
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
          // The filter runs on the table alone (a subquery), so its column names stay unambiguous.
          const sql =
            `SELECT tr."_sl_version", tr."_sl_origin", ${q.key.map((c) => `tr.${quote(c)}`).join(', ')}, d."_sl_match", ${q.columns.map((_, i) => `d."c${i}"`).join(', ')} ` +
            `FROM ${track} tr LEFT JOIN (SELECT ${q.columns.map((c, i) => `${quote(c)} AS "c${i}"`).join(', ')}, ` +
            `${q.key.map((c, i) => `${quote(c)} AS "k${i}"`).join(', ')}, ${match} AS "_sl_match" FROM ${tableName(q.table)}) d ` +
            `ON ${q.key.map((c, i) => `d."k${i}" = tr.${quote(c)}`).join(' AND ')} ` +
            `WHERE tr."_sl_version" > ${p.add(after)} ORDER BY tr."_sl_version" LIMIT ${p.add(limit)}`;
          const rows = (await db.query(query(sql, p.values, 'array'))).rows as unknown[][];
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
      ' ISOLATION LEVEL REPEATABLE READ',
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

/** Host, port, database and user of a postgres:// URL, for messages (never the password). */
function parseUrl(url: string): { host: string; port: number; database: string; user: string } | null {
  try {
    const u = new URL(url);
    return { host: u.hostname, port: Number(u.port || 5432), database: decodeURIComponent(u.pathname.replace(/^\//, '')), user: decodeURIComponent(u.username) };
  } catch {
    return null;
  }
}

