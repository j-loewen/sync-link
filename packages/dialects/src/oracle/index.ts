import oracledb from 'oracledb';
import type { DbColumn, DbForeignKey, DbSchema, DbTable, TrackingInfo } from '@sync-link/protocol';
import {
  DialectError,
  type ChangeQuery,
  type ChangeSummary,
  type Dialect,
  type OracleSettings,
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
import { DbClock } from '../clock';
import { checkEnclosed, columnType, Db, errno, explain, isSqlError, isTimeout, messageOf, missingTable, Params, quote, quoteStored, readExpr, shown, stored, tableName, values } from './sql';
import * as tracking from './tracking';
import { oracleDeclaration, oracleLogicalType } from './types';
import { prepareSessions, runSession } from './write';

/** How long the admin's queries (previews, filter checks, the user source) may run. */
const ADMIN_TIMEOUT_MS = 30_000;
/** How long any other call may take (a write waiting for another transaction's row lock waits as long). */
const CALL_TIMEOUT_MS = 120_000;
/** Seconds sync-link's DDL waits for the applications' transactions on a table (creating its trigger). */
const DDL_LOCK_TIMEOUT_S = 10;

/** sync-link's sessions: number and date formats it relies on, binary sorting (key order of snapshots). */
const SESSION_SETUP =
  "ALTER SESSION SET NLS_NUMERIC_CHARACTERS = '.,' NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS' " +
  "NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF' NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM' NLS_SORT = BINARY NLS_COMP = BINARY";

interface ColumnRow {
  owner: string;
  table: string;
  name: string;
  type: string;
  typeOwner: string | null;
  length: string | number | null;
  bytes: string | number | null;
  charUsed: string | null;
  precision: string | number | null;
  scale: string | number | null;
  nullable: string;
  defaultValue: string | null;
  identity: string | null;
  virtual: string | null;
}
interface KeyRow {
  owner: string;
  table: string;
  name: string;
  kind: string;
  column: string;
}
interface ConstraintRow {
  owner: string;
  table: string;
  name: string;
  kind: 'P' | 'U' | 'R';
  status: string;
  refOwner: string | null;
  refName: string | null;
  column: string;
  position: number;
}
interface ForeignKeyRow {
  owner: string;
  table: string;
  name: string;
  column: string;
  refOwner: string;
  refTable: string;
  refColumn: string;
}

/** Oracle's release name of a version string: 19c, 21c, 23ai; 23.26 and later releases of 23 are called 26ai. */
export function oracleRelease(version: string): string {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  if (major === 23 && minor >= 26) return '26ai';
  return `${major}${major >= 23 ? 'ai' : major >= 12 ? 'c' : 'g'}`;
}

/**
 * Oracle Database (19c+) target database, through node-oracledb's Thin mode (no Oracle Client).
 * sync-link's objects live in the meta schema (DB_META_SCHEMA, or the connecting user's own
 * schema); everything else is only read and written like any other application does.
 */
export class OracleDialect implements Dialect {
  readonly type = 'oracle';
  readonly target: string;
  private pool: oracledb.Pool | null = null;
  private connecting: Promise<void> | null = null;
  private readonly meta: tracking.Meta = { schema: '', defaultSchema: '' };
  private readonly user: string;
  private readonly connectString: string;
  private sessionsReady = false;
  private version = '';
  /** sync-link's own setup steps, one at a time in this process (DDL commits: no transaction serializes them). */
  private setupChain: Promise<unknown> = Promise.resolve();
  /** The database server's clock: change times are reported on sync-link's. */
  private readonly clock = new DbClock(() =>
    this.use(async (db) => {
      const t = (await db.rows<{ t: string }>(`SELECT TO_CHAR(SYS_EXTRACT_UTC(SYSTIMESTAMP), 'YYYY-MM-DD"T"HH24:MI:SS.FF3') AS "t" FROM dual`))[0]?.t;
      return Date.parse(`${t}Z`);
    }),
  );

  constructor(private readonly settings: OracleSettings) {
    const url = settings.url ? parseUrl(settings.url) : null;
    this.user = url?.user || settings.user;
    if (url) this.connectString = `${url.host}:${url.port}/${url.database}`;
    else if (settings.url) this.connectString = settings.url.trim();
    else this.connectString = `${settings.ssl === 'off' ? '' : 'tcps://'}${settings.host}:${settings.port}/${settings.database}`;
    this.target = url ? `${url.host}:${url.port}/${url.database}` : settings.url ? describe(settings.url) : `${settings.host}:${settings.port}/${settings.database}`;
  }

  async connect(): Promise<void> {
    if (this.pool) return;
    this.connecting ??= this.open()
      .then(() => this.clock.measure().catch(() => undefined))
      .finally(() => (this.connecting = null));
    await this.connecting;
  }

  private async open(): Promise<void> {
    const url = this.settings.url ? parseUrl(this.settings.url) : null;
    const ssl = this.settings.ssl;
    let pool: oracledb.Pool | null = null;
    try {
      pool = await oracledb.createPool({
        user: this.user,
        password: url?.password || this.settings.password,
        connectString: this.connectString,
        poolMin: 0,
        poolMax: 10,
        poolIncrement: 1,
        poolTimeout: 30,
        queueTimeout: 60_000,
        transportConnectTimeout: 10,
        ...(ssl === 'no-verify' ? { sslServerDNMatch: false } : {}),
        sessionCallback: (connection, _tag, done) => {
          connection.execute(SESSION_SETUP).then(
            () => done(),
            (err: unknown) => done(err),
          );
        },
      });
      const connection = await pool.getConnection();
      try {
        const info = (
          await connection.execute<{ schema: string }>(`SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AS "schema" FROM dual`, [], { outFormat: oracledb.OUT_FORMAT_OBJECT })
        ).rows?.[0];
        this.meta.defaultSchema = info?.schema ?? stored(this.user);
        this.meta.schema = this.settings.metaSchema ? stored(this.settings.metaSchema) : this.meta.defaultSchema;
        this.version = `Oracle Database ${oracleRelease(connection.oracleServerVersionString)} (${connection.oracleServerVersionString})`;
        if (this.meta.schema !== this.meta.defaultSchema) {
          const found = await connection.execute(`SELECT 1 FROM all_users WHERE username = :s`, { s: this.meta.schema });
          if ((found.rows ?? []).length === 0) {
            throw new DialectError('db_invalid', `DB_META_SCHEMA ${this.settings.metaSchema} is not a schema (user) of the database: sync-link never creates users. Create it, or leave DB_META_SCHEMA empty.`);
          }
        }
      } finally {
        await connection.close().catch(() => undefined);
      }
      this.pool = pool;
    } catch (err) {
      await pool?.close(0).catch(() => undefined);
      throw this.explain(err);
    }
  }

  private explain(err: unknown): DialectError {
    return explain(err, this.target, this.user);
  }

  /**
   * Runs `fn` in a transaction (its errors as they are); commits, or rolls back when `rollback` (the
   * admin's SQL) or on error. Not SET TRANSACTION READ ONLY: Oracle refuses it (ORA-01466) on tables
   * created or changed a few seconds before; a SELECT cannot write anyway (ORA-14551).
   */
  private async transaction<T>(fn: (db: Db) => Promise<T>, { rollback = false, timeout = CALL_TIMEOUT_MS }: { rollback?: boolean; timeout?: number } = {}): Promise<T> {
    await this.connect();
    let connection: oracledb.Connection;
    try {
      connection = await this.pool!.getConnection();
    } catch (err) {
      throw this.explain(err);
    }
    let broken = false;
    try {
      connection.callTimeout = timeout;
      const result = await fn(new Db(connection));
      if (rollback) await connection.rollback();
      else await connection.commit();
      return result;
    } catch (err) {
      // After a call timeout or a lost connection the session is not used again.
      broken = isTimeout(err) || /^NJS-5\d\d$/.test(String((err as { code?: unknown }).code ?? ''));
      if (!broken) await connection.rollback().catch(() => (broken = true));
      throw err;
    } finally {
      await (broken ? connection.close({ drop: true }) : connection.close()).catch(() => undefined);
    }
  }

  /** Runs `fn` in a transaction. Database errors become DialectError. */
  private async use<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    try {
      return await this.transaction(fn);
    } catch (err) {
      throw err instanceof DialectError ? err : this.explain(err);
    }
  }

  /**
   * Runs the admin's SQL in a transaction that is rolled back: SQL errors (syntax, unknown names,
   * types) are the filter's (`code`); anything else is the database's.
   */
  private async rolledBack<T>(code: 'filter_invalid' | 'query_invalid', fn: (db: Db) => Promise<T>): Promise<T> {
    try {
      return await this.transaction(fn, { rollback: true, timeout: ADMIN_TIMEOUT_MS });
    } catch (err) {
      if (err instanceof DialectError) throw err;
      if (isTimeout(err)) throw new DialectError(code, `It ran longer than ${ADMIN_TIMEOUT_MS / 1000} s`, { cause: err });
      if (isSqlError(err)) throw new DialectError(code, messageOf(err), { cause: err });
      throw this.explain(err);
    }
  }

  /**
   * sync-link's setup (DDL): one step at a time in this process, and across servers under the
   * `_sl_locks` setup row, locked by another session for as long as the steps run (Oracle's DDL
   * commits, which would end a lock held by the same session).
   */
  private setup<T>(fn: (db: Db) => Promise<T>, after?: (db: Db) => Promise<void>): Promise<T> {
    const run = this.setupChain.then(async () => {
      await this.connect();
      let lock: oracledb.Connection;
      try {
        lock = await this.pool!.getConnection();
      } catch (err) {
        throw this.explain(err);
      }
      try {
        const db = new Db(lock);
        try {
          await tracking.ensureLocks(db, this.meta);
          await db.rows(`SELECT "id" FROM ${tracking.obj(this.meta, tracking.LOCKS)} WHERE "id" = ${tracking.SETUP_LOCK} FOR UPDATE WAIT 30`);
        } catch (err) {
          if (errno(err) === 30006) throw new DialectError('db_unavailable', 'Another sync-link server is changing the change tracking objects; try again.', { cause: err });
          throw err instanceof DialectError ? err : this.explain(err);
        }
        return await this.use(async (work) => {
          await work.run(`ALTER SESSION SET DDL_LOCK_TIMEOUT = ${DDL_LOCK_TIMEOUT_S}`);
          return fn(work);
        });
      } finally {
        await lock.rollback().catch(() => undefined);
        if (after) await after(new Db(lock)).catch(() => undefined);
        await lock.close().catch(() => undefined);
      }
    });
    this.setupChain = run.catch(() => undefined);
    return run;
  }

  /** The columns of tables and their types (for reading exact values and comparing keys). */
  private types(db: Db, tables: TableRef[]) {
    return tracking.columnTypes(
      db,
      tables.map((t) => tracking.located(this.meta, t)),
    );
  }

  async ping(): Promise<{ version: string }> {
    try {
      await this.use((db) => db.rows('SELECT 1 FROM dual'));
      return { version: this.version };
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async introspect(): Promise<DbSchema> {
    return this.use(async (db) => {
      // Tables of the applications' schemas (not Oracle's own), without sync-link's, temporary, nested and overflow tables,
      // materialized views' and external tables. A separate meta schema is sync-link's alone. Columns and keys are read
      // by owner and kept for these tables: Oracle parses queries on its dictionary views slowly (seconds, for every
      // new user), so they stay small.
      const separate = this.meta.schema !== this.meta.defaultSchema;
      const tables = await db.rows<{ owner: string; name: string }>(
        `SELECT t.owner AS "owner", t.table_name AS "name" FROM all_tables t
         WHERE t.owner IN (SELECT username FROM all_users WHERE oracle_maintained = 'N')${separate ? ' AND t.owner <> :meta' : ''}
           AND t.table_name NOT LIKE '\\_sl\\_%' ESCAPE '\\' AND t.temporary = 'N' AND t.nested = 'NO' AND t.secondary = 'N'
           AND t.dropped = 'NO' AND (t.iot_type IS NULL OR t.iot_type = 'IOT')
           AND NOT EXISTS (SELECT 1 FROM all_mviews mv WHERE mv.owner = t.owner AND mv.container_name = t.table_name)
           AND NOT EXISTS (SELECT 1 FROM all_external_tables x WHERE x.owner = t.owner AND x.table_name = t.table_name)`,
        separate ? { meta: this.meta.schema } : {},
      );
      const owners = [...new Set(tables.map((t) => t.owner))];
      const ownerList = owners.map((_, i) => `:o${i + 1}`).join(', ');
      const ownerBinds = Object.fromEntries(owners.map((o, i) => [`o${i + 1}`, o]));
      const read = async <R extends { owner: string; table: string }>(sql: string) => (owners.length === 0 ? [] : db.rows<R>(sql, ownerBinds));
      const columns = await read<ColumnRow>(
        `SELECT c.owner AS "owner", c.table_name AS "table", c.column_name AS "name", c.data_type AS "type", c.data_type_owner AS "typeOwner",
                c.char_length AS "length", c.data_length AS "bytes", c.char_used AS "charUsed", c.data_precision AS "precision", c.data_scale AS "scale",
                c.nullable AS "nullable", c.data_default AS "defaultValue", c.identity_column AS "identity", c.virtual_column AS "virtual"
         FROM all_tab_cols c WHERE c.owner IN (${ownerList}) AND c.hidden_column = 'NO'
         ORDER BY c.owner, c.table_name, c.column_id`,
      );
      // Primary, unique and foreign keys in one query (the first one on all_constraints in a session costs
      // most); references are found among them: a referenced key's table is one of the tables listed.
      const constraints = await read<ConstraintRow>(
        `SELECT c.owner AS "owner", c.table_name AS "table", c.constraint_name AS "name", c.constraint_type AS "kind", c.status AS "status",
                c.r_owner AS "refOwner", c.r_constraint_name AS "refName", cc.column_name AS "column", cc.position AS "position"
         FROM all_constraints c JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name AND cc.table_name = c.table_name
         WHERE c.owner IN (${ownerList}) AND c.constraint_type IN ('P', 'U', 'R')
         ORDER BY c.owner, c.table_name, c.constraint_name, cc.position`,
      );
      // Unique indexes of plain columns are keys too.
      const indexKeys = await read<KeyRow>(
        `SELECT i.table_owner AS "owner", i.table_name AS "table", i.owner || '.' || i.index_name AS "name", 'I' AS "kind",
                ic.column_name AS "column", ic.column_position AS "position"
         FROM all_indexes i JOIN all_ind_columns ic ON ic.index_owner = i.owner AND ic.index_name = i.index_name
         WHERE i.table_owner IN (${ownerList}) AND i.uniqueness = 'UNIQUE' AND i.index_type IN ('NORMAL', 'NORMAL/REV')
         ORDER BY i.table_owner, i.table_name, i.owner, i.index_name, ic.column_position`,
      );
      const keyColumns = new Map<string, ConstraintRow[]>();
      for (const c of constraints) {
        if (c.kind === 'R') continue;
        const id = `${c.owner}.${c.name}`;
        keyColumns.set(id, [...(keyColumns.get(id) ?? []), c]);
      }
      const keys: KeyRow[] = constraints
        .filter((c) => c.kind !== 'R' && c.status === 'ENABLED')
        .map((c): KeyRow => ({ owner: c.owner, table: c.table, name: `${c.owner}.${c.name}`, kind: c.kind, column: c.column }))
        .concat(indexKeys);
      const foreignKeys: ForeignKeyRow[] = constraints.flatMap((c) => {
        const ref = c.kind === 'R' ? keyColumns.get(`${c.refOwner}.${c.refName}`)?.find((r) => r.position === c.position) : undefined;
        return ref ? [{ owner: c.owner, table: c.table, name: c.name, column: c.column, refOwner: ref.owner, refTable: ref.table, refColumn: ref.column }] : [];
      });
      const own = (owner: string) => owner === this.meta.defaultSchema;
      const sorted = [...tables].sort((a, b) => (own(a.owner) !== own(b.owner) ? (own(a.owner) ? -1 : 1) : a.owner === b.owner ? cmp(shown(a.name), shown(b.name)) : cmp(shown(a.owner), shown(b.owner))));
      const grouped = <R extends { owner: string; table: string }>(rows: R[]) => {
        const map = new Map<string, R[]>();
        for (const r of rows) {
          const id = `${r.owner}.${r.table}`;
          const list = map.get(id);
          if (list) list.push(r);
          else map.set(id, [r]);
        }
        return (t: { owner: string; name: string }) => map.get(`${t.owner}.${t.name}`) ?? [];
      };
      const columnsOf = grouped(columns);
      const keysOf = grouped(keys);
      const foreignKeysOf = grouped(foreignKeys);
      return {
        tables: sorted.map((t): DbTable => {
          const unique = new Map<string, { kind: string; columns: string[] }>();
          for (const k of keysOf(t)) {
            // An index that enforces a constraint has the constraint's name: kept apart, merged below.
            const id = `${k.kind}:${k.name}`;
            const entry = unique.get(id) ?? { kind: k.kind, columns: [] };
            entry.columns.push(k.column);
            unique.set(id, entry);
          }
          const fks = new Map<string, DbForeignKey>();
          for (const f of foreignKeysOf(t)) {
            const fk = fks.get(f.name) ?? { columns: [], refSchema: this.shownSchema(f.refOwner), refTable: shown(f.refTable), refColumns: [] };
            fk.columns.push(shown(f.column));
            fk.refColumns.push(shown(f.refColumn));
            fks.set(f.name, fk);
          }
          // Constraints first: an index that enforces one is the same key.
          const all = [...unique.values()].sort((a, b) => Number(a.kind === 'I') - Number(b.kind === 'I'));
          const primary = all.find((k) => k.kind === 'P')?.columns ?? [];
          const same = (a: string[], b: string[]) => a.length === b.length && a.every((c, i) => c === b[i]);
          const uniqueKeys: string[][] = [];
          for (const k of all) {
            if (k.kind === 'P' || same(k.columns, primary) || uniqueKeys.some((u) => same(u, k.columns))) continue;
            uniqueKeys.push(k.columns);
          }
          return {
            schema: this.shownSchema(t.owner),
            name: shown(t.name),
            columns: columnsOf(t).map((c): DbColumn => {
              const nativeType = c.typeOwner ? `${c.typeOwner}.${c.type}` : oracleDeclaration(tracking.toColumnType(c));
              const generated = c.virtual === 'YES';
              const identity = c.identity === 'YES';
              const fallback = c.defaultValue?.trim() || null;
              return {
                name: shown(c.name),
                nativeType,
                type: c.typeOwner ? null : oracleLogicalType(nativeType),
                nullable: c.nullable === 'Y',
                default: generated || identity ? null : fallback,
                autoIncrement: identity,
                generated,
              };
            }),
            primaryKey: primary.map(shown),
            foreignKeys: [...fks.values()],
            uniqueKeys: uniqueKeys.map((u) => u.map(shown)),
          };
        }),
      };
    });
  }

  private shownSchema(owner: string): string | null {
    return tracking.shownSchema(this.meta, owner);
  }

  async checkFilter(table: TableRef, filter: SqlFilter): Promise<string | null> {
    try {
      await this.rolledBack('filter_invalid', async (db) => {
        const p = new Params();
        // Parsing it checks names and types; 1 = 0 reads no rows.
        await db.arrays(`SELECT 1 FROM ${tableName(table)} WHERE ${p.filter(filter)} AND 1 = 0`, p);
      });
      return null;
    } catch (err) {
      if (err instanceof DialectError && err.code === 'filter_invalid') return err.message;
      throw err;
    }
  }

  async previewRows({ table, columns, orderBy, filter, limit }: PreviewQuery): Promise<PreviewRows> {
    return this.rolledBack('filter_invalid', async (db) => {
      const [types] = await this.types(db, [table]);
      const from = tableName(table);
      const p = new Params();
      const where = filter ? ` WHERE ${p.filter(filter)}` : '';
      const order = orderBy.length > 0 ? ` ORDER BY ${orderBy.map(quote).join(', ')}` : '';
      const select = columns.map((c) => `${readExpr(quote(c), columnType(types!, c))} AS ${quote(c)}`).join(', ');
      const { rows } = await db.arrays(`SELECT ${select} FROM ${from}${where}${order} FETCH FIRST ${Math.trunc(limit)} ROWS ONLY`, p);
      const matching = Number((await db.arrays(`SELECT COUNT(*) FROM ${from}${where}`, p)).rows[0]![0]);
      const total = filter ? Number((await db.arrays(`SELECT COUNT(*) FROM ${from}`)).rows[0]![0]) : matching;
      return { rows, matching, total };
    });
  }

  async runQuery(text: string, limit: number): Promise<QueryResult> {
    const query = text.trim().replace(/;\s*$/, '');
    checkEnclosed(query, 'query_invalid', 'query');
    return this.rolledBack('query_invalid', async (db) => {
      // An inline view: only a query fits there (no second statement, no INSERT/UPDATE/DELETE, no PL/SQL).
      try {
        const { rows, columns } = await db.arrays(`SELECT * FROM (\n${query}\n) FETCH FIRST ${Math.trunc(limit) + 1} ROWS ONLY`);
        return { columns: columns.map(shown), rows: rows.slice(0, limit), truncated: rows.length > limit };
      } catch (err) {
        const n = errno(err);
        if (n === 918 || n === 957) throw new DialectError('query_invalid', `Every column needs a name of its own (AS ...): ${messageOf(err)}`, { cause: err });
        if ((n === 907 || n === 936 || n === 928 || n === 903 || n === 933 || n === 900) && /^\s*(insert|update|delete|merge|create|drop|alter|truncate|begin|declare|call|exec|execute|grant|lock|set)\b/i.test(query)) {
          throw new DialectError('query_invalid', 'The statement returns no rows: it must be one SELECT that only reads data', { cause: err });
        }
        throw err;
      }
    });
  }

  async snapshotRows({ table, columns, key, after, filter, limit }: SnapshotQuery): Promise<unknown[][]> {
    return this.rolledBack('filter_invalid', async (db) => {
      const [types] = await this.types(db, [table]);
      const p = new Params();
      const where: string[] = [];
      if (filter) where.push(p.filter(filter));
      if (after) {
        // (k1, k2) > (a1, a2), which Oracle cannot write: k1 > a1 OR (k1 = a1 AND k2 > a2).
        const typed = after.map((v, i) => p.typed(v, columnType(types!, key[i]!)));
        const or = key.map((_, i) => `(${[...key.slice(0, i).map((c, j) => `${quote(c)} = ${typed[j]}`), `${quote(key[i]!)} > ${typed[i]}`].join(' AND ')})`);
        where.push(`(${or.join(' OR ')})`);
      }
      const select = columns.map((c) => `${readExpr(quote(c), columnType(types!, c))} AS ${quote(c)}`).join(', ');
      const text =
        `SELECT ${select} FROM ${tableName(table)}` +
        (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
        ` ORDER BY ${key.map(quote).join(', ')} FETCH FIRST ${Math.trunc(limit)} ROWS ONLY`;
      return (await db.arrays(text, p)).rows;
    });
  }

  async readChanges(tables: ChangeQuery[], after: number, limit: number): Promise<RecordedChanges> {
    await this.use((db) => tracking.assignVersions(db, this.meta));
    // One read-only transaction: every query sees the same committed state (numbering commits whole).
    return this.rolledBack('filter_invalid', async (db) => {
      const found: RecordedChange[] = [];
      let full = false;
      const bound = await tracking.counter(db, this.meta);
      if (bound === null) return { changes: [], cursor: after, more: false };
      const located = tables.map((q) => tracking.located(this.meta, q.table));
      const tracks = await tracking.tracksOf(db, this.meta, located);
      const allTypes = await this.types(
        db,
        tables.map((q) => q.table),
      );
      for (const [index, q] of tables.entries()) {
        const track = tracks[index];
        if (!track) continue;
        const types = allTypes[index]!;
        const k = q.key.length;
        const p = new Params();
        const from = tableName(q.table);
        // On the row's ROWID: Oracle merges the OUTER APPLY into an outer join and would keep a constant
        // (1) for changes whose row is gone.
        const match = `CASE WHEN ${from}.ROWID IS NOT NULL${q.filter ? ` AND (${p.filter(q.filter)})` : ''} THEN 1 ELSE 0 END`;
        // Per change the row by its key (the table's own names, so the filter's stay as written).
        const text =
          `SELECT sl_tr."_sl_version", sl_tr."_sl_origin", ${q.key.map((c) => readExpr(`sl_tr.${quote(c)}`, columnType(types, c))).join(', ')}, sl_d."_sl_match", ${q.columns.map((_, i) => `sl_d."c${i}"`).join(', ')} ` +
          `FROM (SELECT * FROM ${track} WHERE "_sl_version" > ${p.add(after)} AND "_sl_version" <= ${p.add(bound)} ORDER BY "_sl_version" FETCH FIRST ${Math.trunc(limit)} ROWS ONLY) sl_tr ` +
          `OUTER APPLY (SELECT ${q.columns.map((c, i) => `${readExpr(`${from}.${quote(c)}`, columnType(types, c))} AS "c${i}"`).join(', ')}, ${match} AS "_sl_match" ` +
          `FROM ${from} WHERE ${q.key.map((c) => `${from}.${quote(c)} = sl_tr.${quote(c)}`).join(' AND ')}) sl_d ` +
          `ORDER BY sl_tr."_sl_version"`;
        let rows: unknown[][];
        try {
          rows = (await db.arrays(text, p)).rows;
        } catch (err) {
          // Changed by a repair meanwhile: the table's new sinceVersion makes devices load it again.
          if (missingTable(err) || errno(err) === 1466 || errno(err) === 8176) continue;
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
    });
  }

  async session<T>(origin: string | null, work: (session: WriteSession) => Promise<T>): Promise<T> {
    await this.clock.refresh();
    if (!this.sessionsReady) {
      await this.setup((db) => prepareSessions(db, this.meta));
      this.sessionsReady = true;
    }
    return this.use((db) => runSession(db, this.meta, origin, (session) => work(this.clock.session(session)), (err) => this.explain(err)));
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
    await this.setup((db) => tracking.installTracking(db, this.meta, table));
  }

  async uninstallTracking(table: TableRef): Promise<void> {
    await this.setup((db) => tracking.uninstallTracking(db, this.meta, table));
  }

  async pruneDeleted(upTo: number): Promise<number> {
    return this.use((db) => tracking.pruneDeleted(db, this.meta, upTo));
  }

  async removeTracking(): Promise<void> {
    // The lock table goes last, once its lock is released.
    await this.setup(
      (db) => tracking.removeTracking(db, this.meta),
      async (lock) => void (await lock.run(`DROP TABLE ${tracking.obj(this.meta, tracking.LOCKS)} PURGE`)),
    );
    this.sessionsReady = false;
  }

  async close(): Promise<void> {
    const pool = this.pool;
    this.pool = null;
    this.sessionsReady = false;
    await pool?.close(0).catch(() => undefined);
  }
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The parts of an oracle:// URL; null for anything else (a connect string). */
function parseUrl(url: string): { host: string; port: number; database: string; user: string; password: string } | null {
  if (!/^oracle:\/\//i.test(url.trim())) return null;
  try {
    const u = new URL(url.trim());
    return {
      host: decodeURIComponent(u.hostname),
      port: u.port ? Number(u.port) : 1521,
      database: decodeURIComponent(u.pathname.replace(/^\//, '')),
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
    };
  } catch {
    return null;
  }
}

/** Host, port and service of a connect string, for messages (connect strings hold no password). */
function describe(connect: string): string {
  const s = connect.trim();
  if (s.startsWith('(')) {
    const host = /\(HOST\s*=\s*([^)\s]+)\)/i.exec(s)?.[1] ?? '';
    const port = /\(PORT\s*=\s*(\d+)\)/i.exec(s)?.[1] ?? '';
    const service = /\(SERVICE_NAME\s*=\s*([^)\s]+)\)/i.exec(s)?.[1] ?? /\(SID\s*=\s*([^)\s]+)\)/i.exec(s)?.[1] ?? '';
    return `${host}${port ? `:${port}` : ''}/${service}`;
  }
  return s.replace(/^[a-z]+:\/\//i, '').replace(/\?.*$/, '');
}

