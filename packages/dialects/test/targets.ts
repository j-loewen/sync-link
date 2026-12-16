/**
 * Target databases for tests: a fresh database with the sample data per test, and a connection
 * to it "as another application". The dialect tests and the server tests use it.
 *
 * TEST_DB selects the database the tests run against: sqlite (default), postgres, mysql (MySQL
 * or MariaDB: the server decides), mssql or oracle. The database server comes from TEST_DB_HOST,
 * TEST_DB_PORT (5432, 3306, 1433, 1521), TEST_DB_USER (postgres, root, sa, system) and
 * TEST_DB_PASSWORD (sync-link-dev, for SQL Server Sync-link-dev1, for Oracle sync_link_dev, as in
 * docker-compose.dev-dbs.yml); each test creates its own database there (Oracle: its own schema,
 * a user, in the service TEST_DB_NAME, default FREEPDB1) and drops it afterwards.
 * A database type's own dialect tests run when TEST_DB is that type.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import mssql from 'mssql';
import mysql from 'mysql2/promise';
import oracledb from 'oracledb';
import pg from 'pg';
import type { DialectSettings } from '../src';

export type TestDbType = 'sqlite' | 'postgres' | 'mysql' | 'mssql' | 'oracle';

const SAMPLES = path.resolve(__dirname, '../../../samples');
export const SAMPLE_SQL: Record<TestDbType, string> = {
  sqlite: fs.readFileSync(path.join(SAMPLES, 'sample.sql'), 'utf8'),
  postgres: fs.readFileSync(path.join(SAMPLES, 'sample.postgres.sql'), 'utf8'),
  mysql: fs.readFileSync(path.join(SAMPLES, 'sample.mysql.sql'), 'utf8'),
  mssql: fs.readFileSync(path.join(SAMPLES, 'sample.mssql.sql'), 'utf8'),
  oracle: fs.readFileSync(path.join(SAMPLES, 'sample.oracle.sql'), 'utf8'),
};

export const TEST_DB: TestDbType = (() => {
  const type = (process.env.TEST_DB ?? 'sqlite').trim().toLowerCase();
  if (type === 'sqlite' || type === 'postgres' || type === 'mysql' || type === 'mssql' || type === 'oracle') return type;
  throw new Error(`TEST_DB must be sqlite, postgres, mysql, mssql or oracle, got "${type}"`);
})();

export interface TestServer {
  host: string;
  port: number;
  user: string;
  password: string;
}

const DEFAULTS = {
  postgres: { port: 5432, user: 'postgres', password: 'sync-link-dev' },
  mysql: { port: 3306, user: 'root', password: 'sync-link-dev' },
  mssql: { port: 1433, user: 'sa', password: 'Sync-link-dev1' },
  oracle: { port: 1521, user: 'system', password: 'sync_link_dev' },
};

/** The database server for tests of a type; null unless TEST_DB is that type. */
function testServer(type: 'postgres' | 'mysql' | 'mssql' | 'oracle'): TestServer | null {
  if (TEST_DB !== type) return null;
  const host = process.env.TEST_DB_HOST?.trim();
  if (!host) throw new Error(`TEST_DB is ${type}: set TEST_DB_HOST (and TEST_DB_PORT, TEST_DB_USER, TEST_DB_PASSWORD if not the defaults)`);
  return {
    host,
    port: Number(process.env.TEST_DB_PORT ?? DEFAULTS[type].port),
    user: process.env.TEST_DB_USER ?? DEFAULTS[type].user,
    password: process.env.TEST_DB_PASSWORD ?? DEFAULTS[type].password,
  };
}

/** The PostgreSQL server for tests; null unless TEST_DB is postgres. */
export const pgServer = () => testServer('postgres');
/** The MySQL or MariaDB server for tests; null unless TEST_DB is mysql. */
export const mysqlServer = () => testServer('mysql');
/** The SQL Server for tests; null unless TEST_DB is mssql. */
export const mssqlServer = () => testServer('mssql');
/** The Oracle server for tests (SYSTEM signs in to create a schema per test); null unless TEST_DB is oracle. */
export const oracleServer = () => testServer('oracle');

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
  if (type === 'postgres') return createPostgres(extraSql);
  if (type === 'mysql') return createMysql(extraSql);
  if (type === 'mssql') return createMssql(extraSql);
  if (type === 'oracle') return createOracle(extraSql);
  return createSqlite(extraSql);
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

async function pgSql(server: TestServer, database: string): Promise<TestSql> {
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

/** Values as the MySQL dialect returns them (int64 as bigint, decimals and dates as text). */
const MYSQL_OPTIONS = {
  supportBigNumbers: true,
  bigNumberStrings: true,
  dateStrings: true,
  jsonStrings: true,
  allowPublicKeyRetrieval: true,
  charset: 'utf8mb4',
  typeCast: ((field, next) => {
    const v = next();
    if (v !== null && field.type === 'LONGLONG') return BigInt(String(v));
    return v;
  }) as mysql.TypeCast,
} satisfies mysql.ConnectionOptions;

export async function mysqlSql(server: TestServer, database: string): Promise<TestSql> {
  const db = await mysql.createConnection({ ...server, database, multipleStatements: true, ...MYSQL_OPTIONS });
  db.on('error', () => undefined);
  // The tests' SQL quotes names with " and joins text with || (as PostgreSQL and SQLite do): only on the tests' own connections.
  await db.query("SET SESSION time_zone = '+00:00', sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'ANSI_QUOTES,PIPES_AS_CONCAT')");
  const bind = (params: unknown[]) => params.map((v) => (v instanceof Uint8Array && !Buffer.isBuffer(v) ? Buffer.from(v) : typeof v === 'bigint' ? v.toString() : v));
  const q = async (sql: string, params: unknown[]) => {
    const [rows, fields] = await db.query({ sql, rowsAsArray: true }, bind(params));
    return { rows: rows as unknown as unknown[][], fields: (fields ?? []) as mysql.FieldPacket[] };
  };
  /** Numbers as numbers: BIGINT and DECIMAL fields of friendly rows. */
  const friendly = ({ rows, fields }: { rows: unknown[][]; fields: mysql.FieldPacket[] }) =>
    rows.map((row) =>
      Object.fromEntries(
        fields.map((f, i) => {
          const v = row[i];
          if (v !== null && (f.type === 8 || f.type === 246)) return [f.name, Number(v)];
          return [f.name, v];
        }),
      ),
    );
  let open = true;
  return {
    type: 'mysql',
    exec: async (sql) => void (await db.query(sql)),
    run: async (sql, ...params) => ((await db.query(sql, bind(params)))[0] as mysql.ResultSetHeader).affectedRows,
    all: async <T>(sql: string, ...params: unknown[]) => friendly(await q(sql, params)) as T[],
    get: async <T>(sql: string, ...params: unknown[]) => friendly(await q(sql, params))[0] as T | undefined,
    column: async <T>(sql: string, ...params: unknown[]) => friendly(await q(sql, params)).map((r) => Object.values(r)[0]) as T[],
    raw: async (sql, ...params) => (await q(sql, params)).rows,
    withOrigin: async (origin, work) => {
      await db.query('SET @sync_link_origin = ?', [origin]);
      await db.query('START TRANSACTION');
      try {
        await work();
        await db.query('COMMIT');
      } catch (err) {
        await db.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        await db.query('SET @sync_link_origin = NULL');
      }
    },
    meta: (name) => `\`${database}\`.\`${name}\``,
    close: async () => {
      if (open) await db.end().catch(() => undefined);
      open = false;
    },
  };
}

/** A connection to the MySQL server without a database (to create and drop test databases). */
export const mysqlAdmin = (server: TestServer) => mysql.createConnection({ ...server, multipleStatements: true, ...MYSQL_OPTIONS });

async function createMysql(extraSql: string): Promise<TestTarget> {
  const server = mysqlServer();
  if (!server) throw new Error('No MySQL server for tests: set TEST_DB=mysql and TEST_DB_HOST');
  const database = `sl_test_${process.pid}_${Date.now().toString(36)}_${++databases}`;
  const admin = await mysqlAdmin(server);
  try {
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`);
  } finally {
    await admin.end();
  }
  const opened: TestSql[] = [];
  const connect = async () => {
    const sql = await mysqlSql(server, database);
    opened.push(sql);
    return sql;
  };
  const sql = await connect();
  await sql.exec(SAMPLE_SQL.mysql + extraSql);
  const settings: DialectSettings = {
    type: 'mysql',
    url: null,
    host: server.host,
    port: server.port,
    database,
    user: server.user,
    password: server.password,
    ssl: 'off',
    metaSchema: null,
  };
  return {
    type: 'mysql',
    settings,
    env: {
      DB_TYPE: 'mysql',
      DB_HOST: server.host,
      DB_PORT: String(server.port),
      DB_NAME: database,
      DB_USER: server.user,
      DB_PASSWORD: server.password,
    },
    sql,
    connect,
    close: async () => {
      for (const s of opened) await s.close();
      const drop = await mysqlAdmin(server);
      try {
        await drop.query(`DROP DATABASE IF EXISTS \`${database}\``);
      } finally {
        await drop.end();
      }
    },
  };
}

/** A connection to the SQL Server (master, or a test database): one session, so transactions and session context hold. */
export async function mssqlPool(server: TestServer, database = 'master'): Promise<mssql.ConnectionPool> {
  const pool = new mssql.ConnectionPool({
    server: server.host,
    port: server.port,
    user: server.user,
    password: server.password,
    database,
    options: { encrypt: false, trustServerCertificate: true, useUTC: true },
    pool: { max: 1, min: 0 },
    connectionTimeout: 10_000,
    requestTimeout: 60_000,
  });
  pool.on('error', () => undefined);
  await pool.connect();
  return pool;
}

/**
 * The tests' SQL for SQL Server: `?` placeholders as @p1, @p2, ...; `||` (joining text, as in
 * PostgreSQL and SQLite) as +. Outside quotes only.
 */
export function tsql(text: string): string {
  let n = 0;
  let out = '';
  let quoteChar: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoteChar) {
      if (ch === quoteChar) quoteChar = null;
      out += ch;
    } else if (ch === "'" || ch === '"') {
      quoteChar = ch;
      out += ch;
    } else if (ch === '?') {
      out += `@p${++n}`;
    } else if (ch === '|' && text[i + 1] === '|') {
      out += '+';
      i++;
    } else {
      out += ch;
    }
  }
  return out;
}

const mssqlBind = (request: mssql.Request, params: unknown[]) => {
  params.forEach((v, i) => {
    const name = `p${i + 1}`;
    if (v instanceof Uint8Array) request.input(name, mssql.VarBinary(mssql.MAX), Buffer.from(v));
    else if (typeof v === 'bigint') request.input(name, mssql.BigInt, v.toString());
    else if (typeof v === 'string' || v === null || v === undefined) request.input(name, mssql.NVarChar(mssql.MAX), v ?? null);
    else if (typeof v === 'number' && !Number.isInteger(v)) request.input(name, mssql.Float, v);
    else request.input(name, v);
  });
};

export async function mssqlSql(server: TestServer, database: string): Promise<TestSql> {
  const pool = await mssqlPool(server, database);
  /** Tables with an identity column: each INSERT that names it runs with IDENTITY_INSERT on (as the tests insert ids). */
  let identities: Map<string, string> | null = null;
  const withIdentityInsert = async (text: string): Promise<string> => {
    const inserts = [...text.matchAll(/(^|[;\n])(\s*)INSERT\s+INTO\s+"?(\w+)"?\s*\(([^)]*)\)/gi)];
    if (inserts.length === 0) return text;
    identities ??= new Map(
      (await pool.request().query<{ t: string; c: string }>('SELECT OBJECT_NAME(object_id) AS t, name AS c FROM sys.identity_columns WHERE OBJECTPROPERTY(object_id, \'IsUserTable\') = 1')).recordset.map((r) => [
        r.t.toLowerCase(),
        r.c.toLowerCase(),
      ]),
    );
    // One table at a time may have it on: switched before each INSERT, off at the end.
    let out = '';
    let from = 0;
    let on: string | null = null;
    for (const m of inserts) {
      const table = m[3]!;
      const column = identities.get(table.toLowerCase());
      const named = m[4]!.split(',').map((c) => c.trim().replace(/"/g, '').toLowerCase());
      const wanted = column && named.includes(column) ? table : null;
      if (wanted === on) continue;
      const at = m.index + m[1]!.length;
      out += text.slice(from, at) + (on ? ` SET IDENTITY_INSERT [${on}] OFF;` : '') + (wanted ? ` SET IDENTITY_INSERT [${wanted}] ON;` : '');
      from = at;
      on = wanted;
    }
    return out + text.slice(from) + (on ? `; SET IDENTITY_INSERT [${on}] OFF;` : '');
  };
  const q = async (text: string, params: unknown[], arrays = false) => {
    const request = pool.request();
    request.arrayRowMode = arrays;
    mssqlBind(request, params);
    const statement = await withIdentityInsert(tsql(text));
    // query (sp_executesql) also for arrays without values: only query returns the columns' types.
    return params.length > 0 || arrays ? request.query(statement) : request.batch(statement);
  };
  /**
   * Raw rows with exact values written the way SQL Server writes them as text (as sync-link reads
   * them): decimals with their scale, date and time types in ISO form (fractions to the column's
   * scale, none when zero; the driver's Date holds milliseconds only), datetimeoffset in UTC with Z.
   */
  const rawRows = (result: mssql.IResult<unknown>) => {
    const rows = lastSet<unknown[]>(result);
    const sets = (result as unknown as { columns?: { type: unknown; scale?: number }[][] }).columns ?? [];
    const columns = sets[sets.length - 1] ?? [];
    const fraction = (d: Date, digits: number) => (d.getUTCMilliseconds() === 0 || digits === 0 ? '' : `.${String(d.getUTCMilliseconds()).padStart(3, '0').padEnd(digits, '0')}`);
    const text = (v: unknown, c: { type: unknown; scale?: number } | undefined) => {
      if (v === null || v === undefined || !c) return v;
      const type = c.type;
      if (typeof v === 'number' && (type === mssql.Decimal || type === mssql.Numeric)) return v.toFixed(c.scale ?? 0);
      if (typeof v === 'number' && (type === mssql.Money || type === mssql.SmallMoney)) return v.toFixed(4);
      if (!(v instanceof Date)) return v;
      const iso = v.toISOString().slice(0, 19);
      if (type === mssql.Date) return iso.slice(0, 10);
      if (type === mssql.SmallDateTime) return iso;
      if (type === mssql.DateTime) return iso + fraction(v, 3);
      if (type === mssql.DateTimeOffset) return `${iso}${fraction(v, c.scale ?? 7)}Z`;
      return iso + fraction(v, c.scale ?? 7);
    };
    return rows.map((row) => row.map((v, i) => text(v, columns[i])));
  };
  const lastSet = <T>(result: mssql.IResult<unknown>) => {
    const sets = result.recordsets as unknown as T[][];
    return sets[sets.length - 1] ?? [];
  };
  /** Friendly rows: bigint values as numbers; dates as text, as the other databases' tests read them ('2026-12-15 08:00:00'). */
  const friendly = (result: mssql.IResult<unknown>) => {
    const rows = lastSet<Record<string, unknown>>(result);
    const columns = ((rows as unknown as { columns?: Record<string, { type: unknown }> }).columns ?? {}) as Record<string, { type: unknown }>;
    const value = (k: string, v: unknown) => {
      if (typeof v === 'bigint') return Number(v);
      if (!(v instanceof Date)) return v;
      const iso = v.toISOString();
      if (columns[k]?.type === mssql.Date) return iso.slice(0, 10);
      return `${iso.slice(0, 10)} ${iso.slice(11, 19)}${v.getUTCMilliseconds() ? iso.slice(19, 23) : ''}`;
    };
    return rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, value(k, v)])));
  };
  let open = true;
  return {
    type: 'mssql',
    exec: async (text) => {
      // Its DDL may add tables: the identity columns are looked up again (also after it).
      identities = null;
      await q(text, []).finally(() => (identities = null));
    },
    run: async (text, ...params) => (await q(text, params)).rowsAffected.reduce((a, b) => a + b, 0),
    all: async <T>(text: string, ...params: unknown[]) => friendly(await q(text, params)) as T[],
    get: async <T>(text: string, ...params: unknown[]) => friendly(await q(text, params))[0] as T | undefined,
    column: async <T>(text: string, ...params: unknown[]) => friendly(await q(text, params)).map((r) => Object.values(r)[0]) as T[],
    raw: async (text, ...params) => rawRows(await q(text, params, true)),
    withOrigin: async (origin, work) => {
      await pool.request().input('o', mssql.NVarChar(255), origin).batch("EXEC sp_set_session_context @key = N'sync_link_origin', @value = @o");
      await pool.request().batch('BEGIN TRANSACTION');
      try {
        await work();
        await pool.request().batch('COMMIT');
      } catch (err) {
        await pool.request().batch('IF @@TRANCOUNT > 0 ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        await pool.request().batch("EXEC sp_set_session_context @key = N'sync_link_origin', @value = NULL");
      }
    },
    meta: (name) => `[${MSSQL_META_SCHEMA}].[${name}]`,
    close: async () => {
      if (open) await pool.close().catch(() => undefined);
      open = false;
    },
  };
}

/** sync-link's schema in SQL Server test databases. */
export const MSSQL_META_SCHEMA = 'sync_link';

/** Drops a test database, ending its other sessions (a dialect's pool) first. */
export async function dropMssqlDatabase(server: TestServer, database: string) {
  const admin = await mssqlPool(server);
  try {
    await admin
      .request()
      .batch(`IF DB_ID(N'${database}') IS NOT NULL BEGIN ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${database}]; END`);
  } finally {
    await admin.close();
  }
}

async function createMssql(extraSql: string): Promise<TestTarget> {
  const server = mssqlServer();
  if (!server) throw new Error('No SQL Server for tests: set TEST_DB=mssql and TEST_DB_HOST');
  const database = `sl_test_${process.pid}_${Date.now().toString(36)}_${++databases}`;
  const admin = await mssqlPool(server);
  try {
    await admin.request().batch(`CREATE DATABASE [${database}]`);
  } finally {
    await admin.close();
  }
  const opened: TestSql[] = [];
  const connect = async () => {
    const s = await mssqlSql(server, database);
    opened.push(s);
    return s;
  };
  const sql = await connect();
  await sql.exec(SAMPLE_SQL.mssql + extraSql);
  const settings: DialectSettings = {
    type: 'mssql',
    url: null,
    host: server.host,
    port: server.port,
    instance: null,
    database,
    user: server.user,
    password: server.password,
    ssl: 'off',
    metaSchema: MSSQL_META_SCHEMA,
  };
  return {
    type: 'mssql',
    settings,
    env: {
      DB_TYPE: 'mssql',
      DB_HOST: server.host,
      DB_PORT: String(server.port),
      DB_NAME: database,
      DB_USER: server.user,
      DB_PASSWORD: server.password,
      DB_META_SCHEMA: MSSQL_META_SCHEMA,
    },
    sql,
    connect,
    close: async () => {
      for (const s of opened) await s.close();
      await dropMssqlDatabase(server, database);
    },
  };
}

/** The Oracle service of the test server (FREEPDB1 in docker-compose.dev-dbs.yml); TEST_DB_NAME sets another. */
export const ORACLE_SERVICE = process.env.TEST_DB_NAME?.trim() || 'FREEPDB1';
/** The password of the test schemas (users) the tests create. */
export const ORACLE_TEST_PASSWORD = 'sync_link_dev';

const oracleConnect = (server: TestServer, user = server.user, password = server.password) =>
  oracledb.getConnection({ user, password, connectString: `${server.host}:${server.port}/${ORACLE_SERVICE}` });

/** Columns of sync-link's own tables the tests name: stored in lower case (no sample table has them). */
const SYNC_LINK_COLUMNS = new Set(['key', 'value', 'version', 'origin']);

/**
 * The tests' SQL for Oracle: `?` placeholders as :1, :2, ...; names quoted in lower case ("id",
 * as PostgreSQL and SQLite take them) in upper case, as Oracle stores unquoted names, except
 * sync-link's own ("_sl_version", "value").
 */
export function oracleText(text: string): string {
  let n = 0;
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      const stop = end < 0 ? text.length : end + 1;
      out += text.slice(i, stop);
      i = stop - 1;
    } else if (ch === '"') {
      const end = text.indexOf('"', i + 1);
      const name = text.slice(i + 1, end < 0 ? text.length : end);
      out += `"${/^[a-z][a-z0-9_$#]*$/.test(name) && !SYNC_LINK_COLUMNS.has(name) ? name.toUpperCase() : name}"`;
      i = end < 0 ? text.length : end;
    } else if (ch === '?') {
      out += `:${++n}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Splits a script into statements: SQL ends at ";", PL/SQL (BEGIN, DECLARE, CREATE TRIGGER, ...)
 * at a line with only "/", as in SQL*Plus. Comments before a statement are left out.
 */
export function oracleStatements(script: string): string[] {
  const out: string[] = [];
  let current = '';
  let block = false;
  let i = 0;
  const push = () => {
    const s = current.trim();
    if (s !== '') out.push(s);
    current = '';
    block = false;
  };
  while (i < script.length) {
    const ch = script[i]!;
    if (current.trim() === '') {
      // Skip comments and blank space before a statement; see whether it is PL/SQL.
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      if (script.startsWith('--', i)) {
        while (i < script.length && script[i] !== '\n') i++;
        continue;
      }
      if (script.startsWith('/*', i)) {
        const end = script.indexOf('*/', i + 2);
        i = end < 0 ? script.length : end + 2;
        continue;
      }
      if (ch === '/' && /^\/[ \t]*(\r?\n|$)/.test(script.slice(i))) {
        i++;
        continue;
      }
      block = /^(BEGIN|DECLARE|CREATE\s+(OR\s+REPLACE\s+)?(TRIGGER|PROCEDURE|FUNCTION|PACKAGE|TYPE))\b/i.test(script.slice(i, i + 60));
    }
    if (ch === "'" || ch === '"') {
      const end = script.indexOf(ch, i + 1);
      const stop = end < 0 ? script.length : end + 1;
      current += script.slice(i, stop);
      i = stop;
      continue;
    }
    if (script.startsWith('--', i)) {
      const end = script.indexOf('\n', i);
      const stop = end < 0 ? script.length : end;
      current += script.slice(i, stop);
      i = stop;
      continue;
    }
    if (block && ch === '\n' && /^[ \t]*\/[ \t]*(\r?\n|$)/.test(script.slice(i + 1))) {
      push();
      i = script.indexOf('/', i + 1) + 1;
      continue;
    }
    if (!block && ch === ';') {
      push();
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  push();
  return out;
}

/** "YYYY-MM-DD HH:MM:SS" of a Date the driver made from a DATE or TIMESTAMP (in the process's time zone). */
const localText = (d: Date, separator = ' ') =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}${separator}` +
  `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
const lowerName = (name: string) => (/^[A-Z][A-Z0-9_$#]*$/.test(name) ? name.toLowerCase() : name);

export async function oracleSql(server: TestServer, user: string, password: string): Promise<TestSql> {
  const db = await oracleConnect(server, user, password);
  await db.execute(
    "ALTER SESSION SET NLS_NUMERIC_CHARACTERS = '.,' NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS' NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF' NLS_SORT = BINARY NLS_COMP = BINARY",
  );
  let inTransaction = false;
  /** Tables with an identity column: an INSERT that names it moves the identity past the ids inserted (as the tests insert ids). */
  let identities: Map<string, string> | null = null;
  const pending = new Set<string>();
  const bind = (params: unknown[]) =>
    params.map((v) => (typeof v === 'boolean' ? (v ? 1 : 0) : typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array && !Buffer.isBuffer(v) ? Buffer.from(v) : v));
  const moveIdentities = async () => {
    for (const table of pending) {
      await db.execute(`ALTER TABLE "${table}" MODIFY "${identities?.get(table)}" GENERATED BY DEFAULT AS IDENTITY (START WITH LIMIT VALUE)`);
    }
    pending.clear();
  };
  const noteIdentity = async (text: string) => {
    const insert = /^\s*INSERT\s+INTO\s+"?(\w+)"?\s*\(([^)]*)\)/i.exec(text);
    if (!insert) return;
    identities ??= new Map((await db.execute<[string, string]>('SELECT table_name, column_name FROM user_tab_identity_cols')).rows!.map(([t, c]) => [t, c]));
    const table = insert[1]!.toUpperCase();
    const column = identities.get(table);
    if (column && insert[2]!.split(',').some((c) => c.trim().replace(/"/g, '').toUpperCase() === column)) pending.add(table);
  };
  const execute = async (text: string, params: unknown[], handler?: (m: oracledb.Metadata<unknown>) => oracledb.FetchTypeResponse | undefined) => {
    // SQL ends without ";"; PL/SQL keeps the one after its END.
    const plsql = /^\s*(BEGIN|DECLARE|CREATE\s+(OR\s+REPLACE\s+)?(TRIGGER|PROCEDURE|FUNCTION|PACKAGE|TYPE))\b/i.test(text);
    const statement = oracleText(plsql ? text.trim() : text.trim().replace(/;\s*$/, ''));
    await noteIdentity(statement);
    const result = await db.execute<unknown[]>(statement, bind(params), { outFormat: oracledb.OUT_FORMAT_ARRAY, autoCommit: !inTransaction, fetchTypeHandler: handler });
    if (!inTransaction) await moveIdentities();
    return result;
  };
  /** LOBs as text and bytes. */
  const lobs = (m: oracledb.Metadata<unknown>): oracledb.FetchTypeResponse | undefined => {
    if (m.dbType === oracledb.DB_TYPE_CLOB || m.dbType === oracledb.DB_TYPE_NCLOB) return { type: oracledb.STRING };
    if (m.dbType === oracledb.DB_TYPE_BLOB) return { type: oracledb.BUFFER };
    return undefined;
  };
  /** Friendly rows: lower-case names, numbers as numbers, dates as text ('2026-12-15 08:00:00'). */
  const friendly = (result: oracledb.Result<unknown[]>) =>
    (result.rows ?? []).map((row) =>
      Object.fromEntries(
        (result.metaData ?? []).map((m, i) => {
          const v = row[i];
          if (!(v instanceof Date)) return [lowerName(m.name), v];
          if (m.dbType === oracledb.DB_TYPE_TIMESTAMP_TZ || m.dbType === oracledb.DB_TYPE_TIMESTAMP_LTZ) return [lowerName(m.name), v.toISOString().replace('T', ' ').replace(/\.000Z$|Z$/, '')];
          return [lowerName(m.name), localText(v) + (v.getMilliseconds() ? `.${String(v.getMilliseconds()).padStart(3, '0')}` : '')];
        }),
      ),
    );
  /**
   * Raw rows as sync-link reads them: NUMBER up to 9 digits as numbers, up to 18 as bigint, with a
   * scale as text with every decimal; DATE and TIMESTAMP as ISO text (fractions to the column's
   * digits), with a time zone in UTC with Z.
   */
  const rawHandler = (m: oracledb.Metadata<unknown>): oracledb.FetchTypeResponse | undefined => {
    if (m.dbType === oracledb.DB_TYPE_NUMBER) {
      const p = m.precision ?? 0;
      const s = m.scale ?? 0;
      if (s === 0 && p > 0 && p <= 9) return undefined;
      if (s === 0 && p > 9 && p <= 18) return { type: oracledb.STRING, converter: (v: unknown) => (v === null ? null : BigInt(v as string)) };
      if (s > 0 && s !== -127) return { type: oracledb.STRING, converter: (v: unknown) => (v === null ? null : Number(v).toFixed(s)) };
      return { type: oracledb.STRING, converter: (v: unknown) => (typeof v === 'string' ? v.replace(/^(-?)\./, '$10.') : v) };
    }
    return lobs(m);
  };
  const rawRows = (result: oracledb.Result<unknown[]>) =>
    (result.rows ?? []).map((row) =>
      row.map((v, i) => {
        if (!(v instanceof Date)) return v;
        const m = result.metaData?.[i];
        const digits = m?.dbType === oracledb.DB_TYPE_DATE ? 0 : (m?.precision ?? 0);
        const fraction = digits > 0 ? `.${String(v.getMilliseconds()).padStart(3, '0').padEnd(digits, '0').slice(0, digits)}` : '';
        if (m?.dbType === oracledb.DB_TYPE_TIMESTAMP_TZ || m?.dbType === oracledb.DB_TYPE_TIMESTAMP_LTZ) return `${v.toISOString().slice(0, 19)}${fraction}Z`;
        return `${localText(v, 'T')}${fraction}`;
      }),
    );
  let open = true;
  return {
    type: 'oracle',
    exec: async (text) => {
      // Its DDL may add tables: the identity columns are looked up again (also after it).
      identities = null;
      try {
        for (const statement of oracleStatements(text)) await execute(statement, []);
      } finally {
        identities = null;
      }
    },
    run: async (text, ...params) => (await execute(text, params)).rowsAffected ?? 0,
    all: async <T>(text: string, ...params: unknown[]) => friendly(await execute(text, params, lobs)) as T[],
    get: async <T>(text: string, ...params: unknown[]) => friendly(await execute(text, params, lobs))[0] as T | undefined,
    column: async <T>(text: string, ...params: unknown[]) => friendly(await execute(text, params, lobs)).map((r) => Object.values(r)[0]) as T[],
    raw: async (text, ...params) => rawRows(await execute(text, params, rawHandler)),
    withOrigin: async (origin, work) => {
      inTransaction = true;
      try {
        await db.execute('INSERT INTO "_sl_origin" ("origin") VALUES (:1)', [origin]);
        await work();
        await db.commit();
      } catch (err) {
        await db.rollback().catch(() => undefined);
        throw err;
      } finally {
        inTransaction = false;
        await moveIdentities();
      }
    },
    meta: (name) => `"${name}"`,
    close: async () => {
      if (open) await db.close().catch(() => undefined);
      open = false;
    },
  };
}

/** Drops a test schema (user), ending its sessions (a dialect's pool) first. */
export async function dropOracleUser(server: TestServer, user: string) {
  const admin = await oracleConnect(server);
  try {
    for (let attempt = 0; ; attempt++) {
      const sessions = (await admin.execute<[number, number]>('SELECT sid, serial# FROM v$session WHERE username = :1', [user])).rows ?? [];
      for (const [sid, serial] of sessions) await admin.execute(`ALTER SYSTEM KILL SESSION '${sid},${serial}' IMMEDIATE`).catch(() => undefined);
      try {
        await admin.execute(`DROP USER "${user}" CASCADE`);
        return;
      } catch (err) {
        // ORA-01940: still connected; ORA-01918: gone already.
        if ((err as { errorNum?: number }).errorNum === 1918) return;
        if ((err as { errorNum?: number }).errorNum !== 1940 || attempt >= 20) throw err;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  } finally {
    await admin.close();
  }
}

/** Creates a test schema (user) with the privileges sync-link's docs list for its own schema. */
export async function createOracleUser(server: TestServer, user: string, grants = 'CREATE SESSION, CREATE TABLE, CREATE SEQUENCE, CREATE TRIGGER, CREATE VIEW, CREATE PROCEDURE') {
  const admin = await oracleConnect(server);
  try {
    await admin.execute(`CREATE USER "${user}" IDENTIFIED BY "${ORACLE_TEST_PASSWORD}" DEFAULT TABLESPACE USERS QUOTA UNLIMITED ON USERS`);
    await admin.execute(`GRANT ${grants} TO "${user}"`);
  } finally {
    await admin.close();
  }
}

async function createOracle(extraSql: string): Promise<TestTarget> {
  const server = oracleServer();
  if (!server) throw new Error('No Oracle server for tests: set TEST_DB=oracle and TEST_DB_HOST');
  const user = `SL_TEST_${process.pid}_${Date.now().toString(36)}_${++databases}`.toUpperCase();
  await createOracleUser(server, user);
  const opened: TestSql[] = [];
  const connect = async () => {
    const s = await oracleSql(server, user, ORACLE_TEST_PASSWORD);
    opened.push(s);
    return s;
  };
  const sql = await connect();
  await sql.exec(SAMPLE_SQL.oracle + extraSql);
  const settings: DialectSettings = {
    type: 'oracle',
    url: null,
    host: server.host,
    port: server.port,
    database: ORACLE_SERVICE,
    user,
    password: ORACLE_TEST_PASSWORD,
    ssl: 'off',
    metaSchema: null,
  };
  return {
    type: 'oracle',
    settings,
    env: {
      DB_TYPE: 'oracle',
      DB_HOST: server.host,
      DB_PORT: String(server.port),
      DB_NAME: ORACLE_SERVICE,
      DB_USER: user,
      DB_PASSWORD: ORACLE_TEST_PASSWORD,
    },
    sql,
    connect,
    close: async () => {
      for (const s of opened) await s.close();
      await dropOracleUser(server, user);
    },
  };
}
