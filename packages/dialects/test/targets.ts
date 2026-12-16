/**
 * Target databases for tests: a fresh database with the sample data per test, and a connection
 * to it "as another application". The dialect tests and the server tests use it.
 *
 * TEST_DB selects the database the server tests run against: sqlite (default) or postgres. The
 * PostgreSQL server comes from TEST_DB_HOST, TEST_DB_PORT (5432), TEST_DB_USER (postgres) and
 * TEST_DB_PASSWORD (sync-link-dev, as in docker-compose.dev-dbs.yml); each test creates its own
 * database there and drops it afterwards. The PostgreSQL dialect tests run whenever
 * TEST_DB_HOST is set.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import pg from 'pg';
import type { DialectSettings } from '../src';

export type TestDbType = 'sqlite' | 'postgres';

const SAMPLES = path.resolve(__dirname, '../../../samples');
export const SAMPLE_SQL: Record<TestDbType, string> = {
  sqlite: fs.readFileSync(path.join(SAMPLES, 'sample.sql'), 'utf8'),
  postgres: fs.readFileSync(path.join(SAMPLES, 'sample.postgres.sql'), 'utf8'),
};

export const TEST_DB: TestDbType = (() => {
  const type = (process.env.TEST_DB ?? 'sqlite').trim().toLowerCase();
  if (type === 'sqlite' || type === 'postgres') return type;
  throw new Error(`TEST_DB must be sqlite or postgres, got "${type}"`);
})();

export interface PgServer {
  host: string;
  port: number;
  user: string;
  password: string;
}

/** The PostgreSQL server for tests; null when TEST_DB_HOST is not set. */
export function pgServer(): PgServer | null {
  const host = process.env.TEST_DB_HOST?.trim();
  if (!host) {
    if (TEST_DB === 'postgres') throw new Error('TEST_DB is postgres: set TEST_DB_HOST (and TEST_DB_PORT, TEST_DB_USER, TEST_DB_PASSWORD if not the defaults)');
    return null;
  }
  return {
    host,
    port: Number(process.env.TEST_DB_PORT ?? 5432),
    user: process.env.TEST_DB_USER ?? 'postgres',
    password: process.env.TEST_DB_PASSWORD ?? 'sync-link-dev',
  };
}

/** sync-link's schema in test databases. */
export const PG_META_SCHEMA = 'sync_link';

/**
 * SQL "as another application", the same for every database: `?` placeholders, rows as
 * objects with numbers as numbers (`all`, `get`) or as the driver gives them (`raw`).
 */
export interface TestSql {
  readonly type: TestDbType;
  /** One or more statements without values. */
  exec(sql: string): Promise<void>;
  /** One statement; returns the number of changed rows. */
  run(sql: string, ...params: unknown[]): Promise<number>;
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]>;
  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined>;
  /** The first column of every row. */
  column<T = unknown>(sql: string, ...params: unknown[]): Promise<T[]>;
  /** Rows as arrays of the values the dialect's driver gives (int64 as bigint, decimals as text). */
  raw(sql: string, ...params: unknown[]): Promise<unknown[][]>;
  /** Runs statements in one transaction recorded as a device's (what sync-link's write sessions do). */
  withOrigin(origin: string, work: () => Promise<void>): Promise<void>;
  /** A sync-link object (`_sl_meta`, ...), qualified where the database has a meta schema. */
  meta(name: string): string;
  close(): Promise<void>;
}

export interface TestTarget {
  type: TestDbType;
  settings: DialectSettings;
  /** DB_* variables of the server for this database. */
  env: Record<string, string>;
  /** A connection as another application. */
  sql: TestSql;
  /** Another connection as another application. */
  connect(): Promise<TestSql>;
  close(): Promise<void>;
}

/** A fresh database with the sample data (and `extraSql` run after it). */
export async function createTestTarget({ type = TEST_DB, extraSql = '' }: { type?: TestDbType; extraSql?: string } = {}): Promise<TestTarget> {
  return type === 'postgres' ? createPostgres(extraSql) : createSqlite(extraSql);
}

function createSqlite(extraSql: string): TestTarget {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-link-target-'));
  const file = path.join(dir, 'sample.db');
  const init = new Database(file);
  init.exec(SAMPLE_SQL.sqlite + extraSql);
  init.close();
  const opened: TestSql[] = [];
  const connect = async () => {
    const sql = sqliteSql(file);
    opened.push(sql);
    return sql;
  };
  const sql = sqliteSql(file);
  opened.push(sql);
  return {
    type: 'sqlite',
    settings: { type: 'sqlite', file },
    env: { DB_TYPE: 'sqlite', DB_FILE: file },
    sql,
    connect,
    close: async () => {
      for (const s of opened) await s.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function sqliteSql(file: string): TestSql {
  const db = new Database(file);
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  const bind = (params: unknown[]) => params.map((v) => (typeof v === 'boolean' ? (v ? 1 : 0) : v));
  let open = true;
  return {
    type: 'sqlite',
    exec: async (sql) => void db.exec(sql),
    run: async (sql, ...params) => db.prepare(sql).run(...bind(params)).changes,
    all: async <T>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...bind(params)) as T[],
    get: async <T>(sql: string, ...params: unknown[]) => db.prepare(sql).get(...bind(params)) as T | undefined,
    column: async <T>(sql: string, ...params: unknown[]) => db.prepare(sql).pluck().all(...bind(params)) as T[],
    raw: async (sql, ...params) => db.prepare(sql).raw().safeIntegers().all(...bind(params)) as unknown[][],
    withOrigin: async (origin, work) => {
      // SQLite's writes are synchronous: run the work's statements inside the transaction by hand.
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('UPDATE "_sl_state" SET "origin" = ? WHERE "id" = 1').run(origin);
        await work();
        db.prepare('UPDATE "_sl_state" SET "origin" = NULL WHERE "id" = 1').run();
        db.exec('COMMIT');
      } catch (err) {
        if (db.inTransaction) db.exec('ROLLBACK');
        throw err;
      }
    },
    meta: (name) => `"${name}"`,
    close: async () => {
      if (open) db.close();
      open = false;
    },
  };
}

const PG_PARSERS = {
  getTypeParser(oid: number, format?: string): (value: string) => unknown {
    switch (oid) {
      case 20:
        return (v) => BigInt(v);
      case 1082:
      case 1083:
      case 1114:
      case 1186:
      case 114:
      case 3802:
        return (v) => v;
      case 1184:
        return (v) => v.replace(' ', 'T').replace(/\+00(:00)?$/, 'Z');
      default:
        return pg.types.getTypeParser(oid, format as 'text');
    }
  },
};

/** `?` placeholders (outside quotes) as $1, $2, ... */
export function numbered(sql: string): string {
  let n = 0;
  let out = '';
  let quoteChar: string | null = null;
  for (const ch of sql) {
    if (quoteChar) {
      if (ch === quoteChar) quoteChar = null;
      out += ch;
    } else if (ch === "'" || ch === '"') {
      quoteChar = ch;
      out += ch;
    } else if (ch === '?') {
      out += `$${++n}`;
    } else {
      out += ch;
    }
  }
  return out;
}

const pgBind = (params: unknown[]) => params.map((v) => (v instanceof Uint8Array && !Buffer.isBuffer(v) ? Buffer.from(v) : v));

/** Numbers as numbers: int8 and numeric fields of friendly rows. */
function friendly(result: pg.QueryResult<unknown[]>): Record<string, unknown>[] {
  return result.rows.map((row) =>
    Object.fromEntries(
      result.fields.map((f, i) => {
        const v = row[i];
        if (v !== null && (f.dataTypeID === 20 || f.dataTypeID === 1700)) return [f.name, Number(v)];
        return [f.name, v];
      }),
    ),
  );
}

async function pgSql(server: PgServer, database: string): Promise<TestSql> {
  const client = new pg.Client({ ...server, database, types: PG_PARSERS, options: '-c TimeZone=UTC' });
  client.on('error', () => undefined);
  await client.connect();
  const q = (sql: string, params: unknown[]) => client.query<unknown[]>({ text: numbered(sql), values: pgBind(params), rowMode: 'array' });
  let open = true;
  return {
    type: 'postgres',
    exec: async (sql) => void (await client.query(sql)),
    run: async (sql, ...params) => (await q(sql, params)).rowCount ?? 0,
    all: async <T>(sql: string, ...params: unknown[]) => friendly(await q(sql, params)) as T[],
    get: async <T>(sql: string, ...params: unknown[]) => friendly(await q(sql, params))[0] as T | undefined,
    column: async <T>(sql: string, ...params: unknown[]) => friendly(await q(sql, params)).map((r) => Object.values(r)[0]) as T[],
    raw: async (sql, ...params) => (await q(sql, params)).rows,
    withOrigin: async (origin, work) => {
      await client.query('BEGIN');
      try {
        await client.query(`SELECT set_config('sync_link.origin', $1, true)`, [origin]);
        await work();
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
    },
    meta: (name) => `"${PG_META_SCHEMA}"."${name}"`,
    close: async () => {
      if (open) await client.end().catch(() => undefined);
      open = false;
    },
  };
}

let databases = 0;

async function createPostgres(extraSql: string): Promise<TestTarget> {
  const server = pgServer();
  if (!server) throw new Error('No PostgreSQL server for tests: set TEST_DB_HOST');
  const database = `sl_test_${process.pid}_${Date.now().toString(36)}_${++databases}`;
  const admin = new pg.Client({ ...server, database: 'postgres' });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
  } finally {
    await admin.end();
  }
  const opened: TestSql[] = [];
  const connect = async () => {
    const sql = await pgSql(server, database);
    opened.push(sql);
    return sql;
  };
  const sql = await connect();
  await sql.exec(SAMPLE_SQL.postgres + extraSql);
  const settings: DialectSettings = {
    type: 'postgres',
    url: null,
    host: server.host,
    port: server.port,
    database,
    user: server.user,
    password: server.password,
    ssl: 'off',
    metaSchema: PG_META_SCHEMA,
  };
  return {
    type: 'postgres',
    settings,
    env: {
      DB_TYPE: 'postgres',
      DB_HOST: server.host,
      DB_PORT: String(server.port),
      DB_NAME: database,
      DB_USER: server.user,
      DB_PASSWORD: server.password,
      DB_META_SCHEMA: PG_META_SCHEMA,
    },
    sql,
    connect,
    close: async () => {
      for (const s of opened) await s.close();
      const drop = new pg.Client({ ...server, database: 'postgres' });
      await drop.connect();
      try {
        await drop.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      } finally {
        await drop.end();
      }
    },
  };
}
