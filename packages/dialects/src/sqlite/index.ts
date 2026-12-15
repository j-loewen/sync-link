import fs from 'node:fs';
// "better-sqlite3" is an alias of better-sqlite3-multiple-ciphers: prebuilt binaries, no install script.
import Database from 'better-sqlite3';
import type { DbColumn, DbForeignKey, DbSchema, DbTable } from '@sync-link/protocol';
import { DialectError, META_PREFIX, type Dialect } from '../types';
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
      db.prepare('SELECT count(*) FROM sqlite_master').get();
      this.db = db;
    } catch (err) {
      db?.close();
      throw explain(err, this.target);
    }
  }

  private async open(): Promise<Database.Database> {
    await this.connect();
    return this.db!;
  }

  async ping(): Promise<{ version: string }> {
    const db = await this.open();
    try {
      const row = db.prepare('SELECT sqlite_version() AS v').get() as { v: string };
      return { version: `SQLite ${row.v}` };
    } catch (err) {
      // E.g. the file was replaced or deleted: open it again next time.
      await this.close();
      throw explain(err, this.target);
    }
  }

  async introspect(): Promise<DbSchema> {
    const db = await this.open();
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
  }

  async close(): Promise<void> {
    this.db?.close();
    this.db = null;
  }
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
