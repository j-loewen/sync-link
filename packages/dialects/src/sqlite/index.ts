import fs from 'node:fs';
// "better-sqlite3" is an alias of better-sqlite3-multiple-ciphers: prebuilt binaries, no install script.
import Database from 'better-sqlite3';
import type { DbColumn, DbForeignKey, DbSchema, DbTable, TrackingInfo } from '@sync-link/protocol';
import {
  DialectError,
  META_PREFIX,
  type ChangeQuery,
  type ChangeSummary,
  type Dialect,
  type PreviewQuery,
  type PreviewRows,
  type QueryResult,
  type RecordedChange,
  type RecordedChanges,
  type SnapshotQuery,
  type SqlFilter,
  type SqlValue,
  type TableRef,
  type WriteSession,
} from '../types';
import * as tracking from './tracking';
import { runSession } from './write';
import { sqliteLogicalType } from './types';

interface TableListRow {
  schema: string;
  name: string;
  /** table, view, shadow (of a virtual table), virtual */
  type: string;
  /** WITHOUT ROWID */
  wr: number;
}
interface ColumnRow {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  /** Position in the primary key (1-based), 0 if not part of it. */
  pk: number;
  /** 0 normal, 1 hidden (virtual tables), 2 generated virtual, 3 generated stored */
  hidden: number;
}
interface ForeignKeyRow {
  id: number;
  seq: number;
  table: string;
  from: string;
  /** Null when the key refers to the parent's primary key implicitly. */
  to: string | null;
}
interface IndexRow {
  name: string;
  unique: number;
  /** c: CREATE INDEX, u: UNIQUE constraint, pk: PRIMARY KEY */
  origin: string;
  partial: number;
}

/**
 * SQLite target database: a file on a volume the container shares with the other applications.
 * The file must exist (sync-link never creates an empty one), and it must be on a local disk of
 * the Docker host: SQLite's locking does not work reliably over network shares.
 */
export class SqliteDialect implements Dialect {
  readonly type = 'sqlite';
  private db: Database.Database | null = null;
  /**
   * One connection: while a write session waits (its methods are async), nothing else may use
   * it, or it would read uncommitted rows or write inside the session's transaction.
   */
  private readonly lock = new Mutex();

  constructor(readonly target: string) {}

  async connect(): Promise<void> {
    if (this.db) return;
    if (!fs.existsSync(this.target)) {
      throw new DialectError('db_not_found', `The database file ${this.target} does not exist. Check DB_FILE and the volume it is on.`);
    }
    let db: Database.Database | undefined;
    try {
      db = new Database(this.target, { fileMustExist: true });
      // Other applications write to the same file: wait for their locks instead of failing.
      // Nothing else is changed (journal mode etc. belong to the database's owner).
      db.pragma('busy_timeout = 5000');
      // A setting of this connection only: the database's declared foreign keys (and their
      // cascades) apply to the devices' writes too.
      db.pragma('foreign_keys = ON');
      db.prepare('SELECT count(*) FROM sqlite_master').get();
      this.db = db;
    } catch (err) {
      db?.close();
      throw explain(err, this.target);
    }
  }

  /** Runs `fn` alone on the open connection. Never call a locked method from inside: it would wait forever. */
  private locked<T>(fn: (db: Database.Database) => T | Promise<T>): Promise<T> {
    return this.lock.run(async () => fn(await this.open()));
  }

  private async open(): Promise<Database.Database> {
    await this.connect();
    return this.db!;
  }

  async ping(): Promise<{ version: string }> {
    return this.locked(async (db) => {
      try {
        const row = db.prepare('SELECT sqlite_version() AS v').get() as { v: string };
        return { version: `SQLite ${row.v}` };
      } catch (err) {
        // E.g. the file was replaced or deleted: open it again next time.
        await this.close();
        throw explain(err, this.target);
      }
    });
  }

  async introspect(): Promise<DbSchema> {
    return this.locked(async (db) => {
      const list = db.prepare(`SELECT schema, name, type, wr FROM pragma_table_list WHERE schema = 'main' ORDER BY name`).all() as TableListRow[];
      const tables = list.filter((t) => t.type === 'table' && !t.name.startsWith('sqlite_') && !t.name.startsWith(META_PREFIX));
      // Implicit foreign key targets refer to the parent's primary key.
      const primaryKeys = new Map<string, string[]>();
      const raw = tables.map((t) => {
        const columns = db.prepare('SELECT * FROM pragma_table_xinfo(?) ORDER BY cid').all(t.name) as ColumnRow[];
        const primaryKey = columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
        primaryKeys.set(t.name, primaryKey);
        return { t, columns, primaryKey };
      });
      return {
        tables: raw.map(({ t, columns, primaryKey }): DbTable => {
          // A single INTEGER PRIMARY KEY column of a rowid table is the rowid: SQLite assigns it.
          const rowidAlias =
            !t.wr && primaryKey.length === 1 ? columns.find((c) => c.name === primaryKey[0] && c.type.trim().toUpperCase() === 'INTEGER') : undefined;
          return {
            schema: null,
            name: t.name,
            columns: columns
              .filter((c) => c.hidden !== 1)
              .map(
                (c): DbColumn => ({
                  name: c.name,
                  nativeType: c.type,
                  type: sqliteLogicalType(c.type),
                  // SQLite lets primary key columns of rowid tables hold NULL unless declared NOT NULL; the rowid never is.
                  nullable: c.notnull === 0 && c !== rowidAlias,
                  default: c.dflt_value,
                  autoIncrement: c === rowidAlias,
                  generated: c.hidden === 2 || c.hidden === 3,
                }),
              ),
            primaryKey,
            foreignKeys: foreignKeys(db, t.name, primaryKeys),
            uniqueKeys: uniqueKeys(db, t.name),
          };
        }),
      };
    });
  }

  async checkFilter(table: TableRef, filter: SqlFilter): Promise<string | null> {
    return this.locked(async (db) => {
      try {
        // Runs it (LIMIT 0 reads no rows): binding finds placeholders the admin wrote themselves.
        this.read(() => readOnly(db.prepare(`SELECT 1 FROM ${tableName(table)} WHERE ${condition(filter)} LIMIT 0`)).get(...params(filter)));
        return null;
      } catch (err) {
        if (err instanceof DialectError && err.code === 'filter_invalid') return err.message;
        throw err;
      }
    });
  }

  async previewRows({ table, columns, orderBy, filter, limit }: PreviewQuery): Promise<PreviewRows> {
    return this.locked(async (db) => {
      const from = tableName(table);
      const where = filter ? ` WHERE ${condition(filter)}` : '';
      const values = filter ? params(filter) : [];
      const order = orderBy.length > 0 ? ` ORDER BY ${orderBy.map(quote).join(', ')}` : '';
      return this.read(() => {
        const rows = readOnly(db.prepare(`SELECT ${columns.map(quote).join(', ')} FROM ${from}${where}${order} LIMIT ?`))
          .raw(true)
          .all(...values, limit) as unknown[][];
        const matching = readOnly(db.prepare(`SELECT count(*) FROM ${from}${where}`)).pluck().get(...values) as number;
        const total = filter ? (db.prepare(`SELECT count(*) FROM ${from}`).pluck().get() as number) : matching;
        return { rows, matching, total };
      });
    });
  }

  async runQuery(sql: string, limit: number): Promise<QueryResult> {
    return this.locked(async (db) => {
      let stmt: Database.Statement;
      try {
        stmt = db.prepare(sql);
      } catch (err) {
        if ((err as { code?: string }).code === 'SQLITE_ERROR' || err instanceof RangeError || err instanceof TypeError) {
          throw new DialectError('query_invalid', (err as Error).message, { cause: err });
        }
        throw explain(err, this.target);
      }
      if (!stmt.readonly) throw new DialectError('query_invalid', 'The query must only read data');
      if (!stmt.reader) throw new DialectError('query_invalid', 'The statement returns no rows: it must be a SELECT');
      try {
        const columns = stmt.columns().map((c) => c.name);
        const rows: unknown[][] = [];
        let truncated = false;
        for (const row of stmt.raw(true).iterate() as IterableIterator<unknown[]>) {
          if (rows.length === limit) {
            truncated = true;
            break;
          }
          rows.push(row);
        }
        return { columns, rows, truncated };
      } catch (err) {
        // Placeholders the admin wrote themselves, a function that fails at run time, ...
        if ((err as { code?: string }).code?.startsWith('SQLITE_ERROR') || err instanceof RangeError || err instanceof TypeError) {
          throw new DialectError('query_invalid', (err as Error).message, { cause: err });
        }
        throw explain(err, this.target);
      }
    });
  }

  async snapshotRows({ table, columns, key, after, filter, limit }: SnapshotQuery): Promise<unknown[][]> {
    return this.locked(async (db) => {
      const where = [filter ? condition(filter) : null, after ? `(${key.map(quote).join(', ')}) > (${key.map(() => '?').join(', ')})` : null].filter((w) => w !== null);
      const sql =
        `SELECT ${columns.map(quote).join(', ')} FROM ${tableName(table)}` +
        (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
        ` ORDER BY ${key.map(quote).join(', ')} LIMIT ?`;
      return this.read(() =>
        readOnly(db.prepare(sql))
          .raw(true)
          .safeIntegers(true)
          .all(...(filter ? params(filter) : []), ...bind(after ?? []), limit) as unknown[][],
      );
    });
  }

  async readChanges(tables: ChangeQuery[], after: number, limit: number): Promise<RecordedChanges> {
    return this.locked(async (db) => {
      return this.read(() =>
        db.transaction(() => {
          const found: RecordedChange[] = [];
          let full = false;
          const registered = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_sl_tables'`).get() !== undefined;
          tables.forEach((q, index) => {
            const trackKey = registered ? (db.prepare('SELECT "track_key" FROM "_sl_tables" WHERE "table_name" = ?').pluck().get(q.table.name) as string | undefined) : undefined;
            if (trackKey === undefined) return;
            const track = quote(`${META_PREFIX}track_${trackKey}`);
            const k = q.key.length;
            const match = q.filter ? `CASE WHEN ${condition(q.filter)} THEN 1 ELSE 0 END` : '1';
            // The filter runs on the table alone (a subquery), so its column names stay unambiguous.
            const sql =
              `SELECT tr."_sl_version", tr."_sl_origin", ${q.key.map((c) => `tr.${quote(c)}`).join(', ')}, d."_sl_match", ${q.columns.map((_, i) => `d."c${i}"`).join(', ')} ` +
              `FROM ${track} tr LEFT JOIN (SELECT ${q.columns.map((c, i) => `${quote(c)} AS "c${i}"`).join(', ')}, ` +
              `${q.key.map((c, i) => `${quote(c)} AS "k${i}"`).join(', ')}, ${match} AS "_sl_match" FROM ${tableName(q.table)}) d ` +
              `ON ${q.key.map((c, i) => `d."k${i}" IS tr.${quote(c)}`).join(' AND ')} ` +
              `WHERE tr."_sl_version" > ? ORDER BY tr."_sl_version" LIMIT ?`;
            const rows = readOnly(db.prepare(sql))
              .raw(true)
              .safeIntegers(true)
              .all(...(q.filter ? params(q.filter) : []), after, limit) as unknown[][];
            if (rows.length === limit) full = true;
            for (const r of rows) {
              const matches = r[2 + k] !== null && Number(r[2 + k]) === 1;
              found.push({ table: index, version: Number(r[0]), origin: (r[1] as string | null) ?? null, key: r.slice(2, 2 + k), row: matches ? r.slice(3 + k) : null });
            }
          });
          found.sort((a, b) => a.version - b.version);
          const changes = found.slice(0, limit);
          return { changes, cursor: changes.at(-1)?.version ?? after, more: found.length > limit || full };
        })(),
      );
    });
  }

  async session<T>(origin: string | null, work: (session: WriteSession) => Promise<T>): Promise<T> {
    return this.locked((db) => runSession(db, origin, work, (err) => explain(err, this.target)));
  }

  async changedSince(after: number): Promise<ChangeSummary> {
    return this.locked((db) => this.guard(() => tracking.changedSince(db, after)));
  }

  async trackingStatus(): Promise<TrackingInfo> {
    return this.locked(async (db) => {
      return this.guard(() => tracking.trackingStatus(db));
    });
  }

  async installTracking(table: TableRef): Promise<void> {
    return this.locked(async (db) => {
      this.guard(() => tracking.installTracking(db, table));
    });
  }

  async uninstallTracking(table: TableRef): Promise<void> {
    return this.locked(async (db) => {
      this.guard(() => tracking.uninstallTracking(db, table));
    });
  }

  async pruneDeleted(upTo: number): Promise<number> {
    return this.locked((db) => this.guard(() => tracking.pruneDeleted(db, upTo)));
  }

  async removeTracking(): Promise<void> {
    return this.locked(async (db) => {
      this.guard(() => tracking.removeTracking(db));
    });
  }

  /** Runs `work` in one write transaction recorded as changes of this origin (a device id). */
  async withOrigin<T>(origin: string, work: (db: Database.Database) => T): Promise<T> {
    return this.locked(async (db) => {
      return this.guard(() => tracking.withOrigin(db, origin, () => work(db)));
    });
  }

  /** Database errors as DialectError (busy, read-only file, ...); DialectErrors pass. */
  private guard<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (err instanceof DialectError) throw err;
      throw explain(err, this.target);
    }
  }

  /**
   * Runs a query that contains the admin's filter: SQL errors (syntax, unknown column, wrong
   * placeholders, more than one statement) are the filter's; anything else is the database's.
   */
  private read<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (err instanceof DialectError) throw err;
      if ((err as { code?: string }).code === 'SQLITE_ERROR' || err instanceof RangeError || err instanceof TypeError) {
        throw new DialectError('filter_invalid', (err as Error).message, { cause: err });
      }
      throw explain(err, this.target);
    }
  }

  async close(): Promise<void> {
    this.db?.close();
    this.db = null;
  }
}

/** Runs functions one after another. */
class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const tableName = (t: TableRef) => (t.schema ? `${quote(t.schema)}.${quote(t.name)}` : quote(t.name));
/** The filter in parentheses; on lines of its own, so a trailing -- comment cannot swallow the parenthesis. */
const condition = (f: SqlFilter) => `(\n${f.sql.join('?')}\n)`;
/** SQLite has no booleans; the driver wants Buffers for bytes. */
const bind = (values: SqlValue[]) =>
  values.map((v) => (typeof v === 'boolean' ? (v ? 1 : 0) : v instanceof Uint8Array && !Buffer.isBuffer(v) ? Buffer.from(v.buffer, v.byteOffset, v.byteLength) : v));
const params = (f: SqlFilter) => bind(f.params);

/** Filters only read: a statement that would write is refused before it runs. */
function readOnly(stmt: Database.Statement): Database.Statement {
  if (!stmt.readonly) throw new DialectError('filter_invalid', 'The filter must only read data');
  return stmt;
}

function foreignKeys(db: Database.Database, table: string, primaryKeys: Map<string, string[]>): DbForeignKey[] {
  const rows = db.prepare('SELECT * FROM pragma_foreign_key_list(?) ORDER BY id, seq').all(table) as ForeignKeyRow[];
  const byId = new Map<number, ForeignKeyRow[]>();
  for (const r of rows) byId.set(r.id, [...(byId.get(r.id) ?? []), r]);
  return [...byId.values()].map((parts) => {
    const refTable = parts[0]!.table;
    const implicit = primaryKeys.get(refTable) ?? [];
    return {
      columns: parts.map((p) => p.from),
      refSchema: null,
      refTable,
      refColumns: parts.map((p, i) => p.to ?? implicit[i] ?? ''),
    };
  });
}

function uniqueKeys(db: Database.Database, table: string): string[][] {
  const indexes = db.prepare('SELECT * FROM pragma_index_list(?)').all(table) as IndexRow[];
  const keys: string[][] = [];
  for (const ix of indexes) {
    if (!ix.unique || ix.partial || ix.origin === 'pk') continue;
    const cols = db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(ix.name) as { name: string | null }[];
    // Expression indexes have no column names: they do not identify rows by plain columns.
    if (cols.length > 0 && cols.every((c) => c.name !== null)) keys.push(cols.map((c) => c.name!));
  }
  return keys;
}

/** A readable message for what the admin has to fix; SQLite itself only says "unable to open database file". */
function explain(err: unknown, file: string): DialectError {
  const code = (err as { code?: string }).code;
  const who = typeof process.getuid === 'function' ? ` (uid ${process.getuid()})` : '';
  if (code === 'SQLITE_NOTADB') {
    return new DialectError('db_invalid', `${file} is not a SQLite database, or it is encrypted.`, { cause: err });
  }
  if (code === 'SQLITE_CANTOPEN' || code === 'SQLITE_READONLY' || code === 'SQLITE_PERM' || code === 'SQLITE_AUTH') {
    return new DialectError(
      'db_access',
      `The server${who} cannot open ${file}: it needs read and write access to the file and to its folder (for SQLite's journal files).`,
      { cause: err },
    );
  }
  return new DialectError('db_unavailable', `Cannot use ${file}: ${(err as Error).message}`, { cause: err });
}
