import oracledb from 'oracledb';
import { DialectError, type SqlFilter, type SqlValue, type TableRef } from '../types';
import { fractionDigits, valueKind, type OracleColumnType } from './types';

/*
 * Names. Oracle keeps unquoted names in upper case (CUSTOMERS); sync-link shows such names in lower
 * case (customers), as the other databases' names usually are, and quotes them in upper case again
 * in SQL. Names with lower-case letters or other characters are quoted exactly. (A table created
 * as "customers", quoted and in lower case, cannot be told apart from CUSTOMERS: not supported.)
 */
const STORED_PLAIN = /^[A-Z][A-Z0-9_$#]*$/;
const SHOWN_PLAIN = /^[a-z][a-z0-9_$#]*$/;
/** A name as Oracle stores it (in the data dictionary) from a name as sync-link shows it. */
export const stored = (name: string) => (SHOWN_PLAIN.test(name) ? name.toUpperCase() : name);
/** A name as sync-link shows it from a name as Oracle stores it. */
export const shown = (name: string) => (STORED_PLAIN.test(name) ? name.toLowerCase() : name);
/** A quoted name (from a name as shown). */
export const quote = (name: string) => `"${stored(name).replaceAll('"', '""')}"`;
/** A quoted name exactly as stored. */
export const quoteStored = (name: string) => `"${name.replaceAll('"', '""')}"`;
/** A table; without a schema the connection's current schema finds it. */
export const tableName = (t: TableRef) => (t.schema === null ? quote(t.name) : `${quote(t.schema)}.${quote(t.name)}`);
/** A '...' literal. */
export const literal = (s: string) => `'${s.replaceAll("'", "''")}'`;

/** A value as the driver binds it. */
export function bindable(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return Buffer.byteLength(v, 'utf8') > 4000 ? { val: v, type: oracledb.DB_TYPE_CLOB } : v;
  // Oracle before 23ai has no BOOLEAN in SQL; 23ai takes 1 and 0 for BOOLEAN columns too.
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'number') return v;
  if (v instanceof Uint8Array) {
    const b = Buffer.isBuffer(v) ? v : Buffer.from(v.buffer, v.byteOffset, v.byteLength);
    return b.length > 2000 ? { val: b, type: oracledb.DB_TYPE_BLOB } : b;
  }
  if (v instanceof Date) return v;
  return String(v);
}

/**
 * A datetime as text that TO_DATE/TO_TIMESTAMP take with `DATETIME_FORMAT`: "YYYY-MM-DD
 * HH:MM:SS.fffffffff", in UTC when the value has a zone. A date alone is midnight. Anything else
 * stays as it is (the database refuses it).
 */
export function oracleDatetime(v: string): string {
  const m = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d)(?::(\d\d))?(?:\.(\d+))?)?\s*(Z|[+-]\d\d(?::?\d\d)?)?$/i.exec(v.trim());
  if (!m) return v;
  const [, date, hm = '00:00', s = '00', fraction = '', zone] = m;
  if (!zone || /^(Z|[+-]00(:?00)?)$/i.test(zone)) return `${date} ${hm}:${s}.${fraction.slice(0, 9).padEnd(9, '0')}`;
  const d = new Date(v.trim());
  if (Number.isNaN(d.getTime())) return v;
  const iso = d.toISOString();
  // Below milliseconds the zone's conversion keeps the digits as they are.
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}.${(iso.slice(20, 23) + fraction.slice(3, 9)).padEnd(9, '0')}`;
}
export const DATETIME_FORMAT = "'YYYY-MM-DD HH24:MI:SS.FF9'";

/** A value written to a column of a type: datetimes converted from text whatever the session's formats. */
export function writeExpr(placeholder: string, type: OracleColumnType | undefined): string {
  switch (valueKind(type)) {
    case 'date':
      return `CAST(TO_TIMESTAMP(${placeholder}, ${DATETIME_FORMAT}) AS DATE)`;
    case 'timestamp':
      return `TO_TIMESTAMP(${placeholder}, ${DATETIME_FORMAT})`;
    case 'timestamptz':
    case 'timestampltz':
      return `FROM_TZ(TO_TIMESTAMP(${placeholder}, ${DATETIME_FORMAT}), '+00:00')`;
    case 'char':
      // CHAR columns compare blank-padded only with CHAR values.
      return `CAST(${placeholder} AS ${type!.type.toUpperCase() === 'NCHAR' ? `NCHAR(${type!.length})` : `CHAR(${type!.length} CHAR)`})`;
    default:
      return placeholder;
  }
}

/** A value for a column as the driver binds it: datetimes as `oracleDatetime` text. */
export function columnValue(v: unknown, type: OracleColumnType | undefined): unknown {
  const kind = valueKind(type);
  if (typeof v === 'string' && (kind === 'date' || kind === 'timestamp' || kind === 'timestamptz' || kind === 'timestampltz')) return oracleDatetime(v);
  return v;
}

/** Collects the values of one statement as :p1, :p2, ... (bound by name: never part of the SQL text). */
export class Params {
  readonly binds: Record<string, unknown> = {};
  private n = 0;
  add(value: SqlValue | unknown): string {
    const name = `p${++this.n}`;
    this.binds[name] = bindable(value);
    return `:${name}`;
  }
  /** A value converted to a column's type (key comparisons, writes); NULL as a literal (it has no type). */
  typed(value: unknown, type: OracleColumnType | undefined): string {
    if (value === null || value === undefined) return 'NULL';
    return writeExpr(this.add(columnValue(value, type)), type);
  }
  /**
   * The filter in parentheses with its values bound; on lines of its own, so a trailing comment
   * cannot swallow the parenthesis.
   */
  filter(f: SqlFilter): string {
    checkEnclosed(f.sql.join('0'), 'filter_invalid', 'filter');
    let text = f.sql[0] ?? '';
    for (let i = 1; i < f.sql.length; i++) text += this.add(f.params[i - 1] ?? null) + f.sql[i];
    return this.without(`(\n${text}\n)`, f.without);
  }
  private without(condition: string, w: SqlFilter['without']): string {
    if (!w) return condition;
    const column = quote(w.column);
    if (typeof w.value !== 'string') return `(${condition} AND (${column} IS NULL OR ${column} <> ${this.add(w.value)}))`;
    // Strings: LIKE (with its wildcards escaped) because CLOBs cannot be compared with <> (ORA-22848);
    // RTRIM because CHAR columns are padded with blanks.
    const value = this.add(w.value.replace(/[\\%_]/g, '\\$&'));
    return `(${condition} AND (${column} IS NULL OR NOT (RTRIM(${column}) LIKE ${value} ESCAPE '\\')))`;
  }
}

/** Values for a statement without a Params object: [v1, v2] as :p1, :p2. */
export const values = (...vs: unknown[]): Record<string, unknown> => Object.fromEntries(vs.map((v, i) => [`p${i + 1}`, bindable(v)]));

/** What `scan` found outside string literals, quoted names and comments. */
interface Scan {
  /** Lowest parenthesis depth reached (negative: a ")" closes more than the text opened). */
  lowest: number;
  depth: number;
  semicolon: boolean;
  /** A :bind variable: it would take the place of sync-link's values. */
  variable: boolean;
  /** An unterminated literal, quoted name or comment. */
  open: boolean;
}

const CLOSERS: Record<string, string> = { '[': ']', '{': '}', '(': ')', '<': '>' };

/** Scans Oracle SQL: '...', N'...' and q'[...]' literals, "..." names, -- and /* *\/ comments. */
export function scan(text: string): Scan {
  const s: Scan = { lowest: 0, depth: 0, semicolon: false, variable: false, open: false };
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    // q'X...X' (also nq'...'): the text ends at the delimiter (or its closing bracket) before a quote.
    const word = (at: number) => /[\p{L}\d_$#]/u.test(text[at] ?? '');
    const qQuote = (ch === 'q' || ch === 'Q') && text[i + 1] === "'" && (!word(i - 1) || (/[nN]/.test(text[i - 1] ?? '') && !word(i - 2)));
    if (qQuote) {
      const open = text[i + 2];
      if (open === undefined) {
        s.open = true;
        break;
      }
      const close = CLOSERS[open] ?? open;
      const end = text.indexOf(`${close}'`, i + 3);
      if (end < 0) {
        s.open = true;
        break;
      }
      i = end + 2;
    } else if (ch === "'" || ch === '"') {
      i++;
      let closed = false;
      while (i < text.length) {
        if (text[i] === ch) {
          if (ch === "'" && text[i + 1] === "'") i += 2;
          else {
            closed = true;
            i++;
            break;
          }
        } else i++;
      }
      if (!closed) s.open = true;
    } else if (ch === '-' && text[i + 1] === '-') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) {
        s.open = true;
        break;
      }
      i = end + 2;
    } else {
      if (ch === '(') s.depth++;
      else if (ch === ')') s.lowest = Math.min(s.lowest, --s.depth);
      else if (ch === ';') s.semicolon = true;
      else if (ch === ':' && /[\p{L}\d_"]/u.test(text[i + 1] ?? '')) s.variable = true;
      i++;
    }
  }
  return s;
}

/**
 * Checks a filter or query for text that would end sync-link's parentheses around it (a second
 * statement, a subquery's end), and for bind variables of its own.
 */
export function checkEnclosed(text: string, code: 'filter_invalid' | 'query_invalid', what: string) {
  const s = scan(text);
  if (s.open) throw new DialectError(code, `The ${what} has an unterminated string, quoted name or comment`);
  if (s.lowest < 0 || s.depth !== 0) throw new DialectError(code, `The ${what} has unbalanced parentheses`);
  if (s.semicolon) throw new DialectError(code, `The ${what} contains a ";": it must be one ${what === 'query' ? 'SELECT' : 'condition'}`);
  if (s.variable) throw new DialectError(code, `The ${what} contains a :variable${what === 'filter' ? ': use {{variables}} instead' : ''}`);
}

/** Oracle's error number (ORA-nnnnn) of a failed statement; undefined for the driver's own errors. */
export const errno = (err: unknown): number | undefined => {
  const e = err as { errorNum?: unknown; code?: unknown };
  if (typeof e.code === 'string' && !e.code.startsWith('ORA-')) return undefined;
  return typeof e.errorNum === 'number' && e.errorNum > 0 ? e.errorNum : undefined;
};
/** The driver's error code: ORA-01017, NJS-500, ... */
const code = (err: unknown): string | undefined => {
  const c = (err as { code?: unknown }).code;
  return typeof c === 'string' ? c : undefined;
};
/** The message without the link to Oracle's error help. */
export const messageOf = (err: unknown): string =>
  String((err as Error).message ?? err)
    .split('\n')
    .filter((line) => !/^Help: https?:/.test(line.trim()))
    .join('\n')
    .trim();

/** The ORA- errors inside a PL/SQL compile error (ORA-06550 ... PL/SQL: ORA-00942: ...). */
const inner = (err: unknown): number[] => [...messageOf(err).matchAll(/ORA-(\d{5})/g)].map((m) => Number(m[1]));
/** A table or view that is not there (also inside a PL/SQL block). */
export const missingTable = (err: unknown) => errno(err) === 942 || (errno(err) === 6550 && inner(err).includes(942)) || errno(err) === 4043;

/** The driver's call timeout. */
export const isTimeout = (err: unknown) => code(err) === 'NJS-123';

/** Waits and conflicts with other writers: the database's state, not the statement's fault. */
export const CONTENTION_ERRORS = new Set([54, 60, 30006, 8177, 1466, 8176, 4021]);

/** Access denied: privileges, tablespace quota. */
const PERMISSION_ERRORS = new Set([1031, 1950, 1536, 1045, 1749, 1720, 4089]);

/** The driver lost or never got the connection. */
const CONNECTION_CODES = /^NJS-(500|501|503|505|510|511|513|515|516|520|521|040|076)$/;

/**
 * Errors of a statement that contains the admin's SQL (filter, query): syntax, unknown names,
 * types, conversions (any ORA- error except waits, permissions and lost connections).
 */
export function isSqlError(err: unknown): boolean {
  const n = errno(err);
  if (n === undefined) return err instanceof TypeError || err instanceof RangeError || /^NJS-(097|098|044|011)$/.test(code(err) ?? '');
  return !PERMISSION_ERRORS.has(n) && !CONTENTION_ERRORS.has(n) && !(n >= 3113 && n <= 3135) && n !== 1012 && n !== 28;
}

/** A readable message for what the admin has to fix. */
export function explain(err: unknown, target: string, user: string): DialectError {
  if (err instanceof DialectError) return err;
  const n = errno(err);
  const c = code(err) ?? '';
  const message = messageOf(err);
  if (n === 1017 || n === 1005) return new DialectError('db_access', `Oracle refused user ${user} at ${target}: check DB_USER and DB_PASSWORD (${message}).`, { cause: err });
  if (n === 28000 || n === 28001 || n === 1045) return new DialectError('db_access', `Oracle refused user ${user} at ${target}: ${message}`, { cause: err });
  if (n === 12514 || n === 12505 || c === 'NJS-518' || c === 'NJS-519') {
    return new DialectError('db_not_found', `The listener at ${target} does not know the service: check DB_NAME, the service name such as FREEPDB1 or ORCLPDB1 (${message}).`, { cause: err });
  }
  if (n !== undefined && PERMISSION_ERRORS.has(n)) {
    return new DialectError('db_access', `User ${user} lacks a privilege: ${message}. docs/databases.md lists the privileges sync-link needs.`, { cause: err });
  }
  if (CONNECTION_CODES.test(c) || /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT/.test(message)) {
    return new DialectError('db_unavailable', `Cannot reach Oracle at ${target} (${c || 'network'}): check DB_HOST and DB_PORT, and that the database runs. ${message}`, { cause: err });
  }
  if (/certificate|self[- ]signed|SSL|TLS/i.test(message) && !n) {
    return new DialectError('db_unavailable', `The TLS connection to Oracle at ${target} failed: ${message}. DB_SSL=no-verify does not match the server's name.`, { cause: err });
  }
  if (n === 30006 || n === 54) return new DialectError('db_unavailable', `Oracle at ${target}: a lock wait took too long (another transaction holds the rows): ${message}`, { cause: err });
  if (n === 60) return new DialectError('db_unavailable', `Oracle at ${target}: deadlock with another transaction, try again: ${message}`, { cause: err });
  if (isTimeout(err)) return new DialectError('db_unavailable', `Oracle at ${target}: a statement ran too long: ${message}`, { cause: err });
  return new DialectError('db_unavailable', `Oracle at ${target}: ${message}`, { cause: err });
}

/** A TO_CHAR format for NUMBER(p,s) with s > 0: every digit after the point, one before it. */
const decimalFormat = (precision: number, scale: number) => `'FM${'9'.repeat(Math.max(precision - scale - 1, 0))}0.${'0'.repeat(scale)}'`;
const ISO = `'YYYY-MM-DD"T"HH24:MI:SS'`;
const isoFraction = (digits: number) => (digits > 0 ? `'YYYY-MM-DD"T"HH24:MI:SS.FF${digits}'` : ISO);

/**
 * How a value of a column is read: exact decimals and datetimes as text (the driver would round
 * them, or make them Dates in the process's time zone). int64 comes as bigint (`fetchTypeHandler`).
 */
export function readExpr(expr: string, type: OracleColumnType | undefined): string {
  switch (valueKind(type)) {
    case 'decimal':
      // TO_CHAR without a format writes integers exactly.
      return type!.scale !== null && type!.scale > 0 ? `TO_CHAR(${expr}, ${decimalFormat(type!.precision ?? 38, type!.scale)})` : `TO_CHAR(${expr})`;
    case 'date':
      return `TO_CHAR(${expr}, ${ISO})`;
    case 'timestamp':
      return `TO_CHAR(${expr}, ${isoFraction(fractionDigits(type))})`;
    // (NULL || 'Z' would be 'Z'.)
    case 'timestamptz':
      return `NVL2(${expr}, TO_CHAR(SYS_EXTRACT_UTC(${expr}), ${isoFraction(fractionDigits(type))}) || 'Z', NULL)`;
    case 'timestampltz':
      return `NVL2(${expr}, TO_CHAR(SYS_EXTRACT_UTC(CAST(${expr} AS TIMESTAMP WITH TIME ZONE)), ${isoFraction(fractionDigits(type))}) || 'Z', NULL)`;
    default:
      return expr;
  }
}

/** The columns of a table: name (as shown) → type. */
export type ColumnTypes = Map<string, OracleColumnType>;
/** A column's type by its name as shown (or as stored). */
export function columnType(types: ColumnTypes, name: string): OracleColumnType | undefined {
  return types.get(name) ?? types.get(shown(name)) ?? [...types.entries()].find(([n]) => stored(n) === stored(name))?.[1];
}

/**
 * Values as sync-link reads them: NUMBER up to 9 digits as numbers, up to 18 as bigint, any
 * other NUMBER as text (exact); LOBs as text and bytes.
 */
export function fetchTypeHandler(m: oracledb.Metadata<unknown>): oracledb.FetchTypeResponse | undefined {
  if (m.dbType === oracledb.DB_TYPE_NUMBER) {
    const p = m.precision ?? 0;
    const s = m.scale ?? 0;
    if (s === 0 && p > 0 && p <= 9) return undefined;
    if (s === 0 && p > 9 && p <= 18) return { type: oracledb.STRING, converter: (v: unknown) => (v === null || v === undefined ? null : BigInt(v as string)) };
    return { type: oracledb.STRING, converter: (v: unknown) => (typeof v === 'string' ? numberText(v) : v) };
  }
  if (m.dbType === oracledb.DB_TYPE_CLOB || m.dbType === oracledb.DB_TYPE_NCLOB) return { type: oracledb.STRING };
  if (m.dbType === oracledb.DB_TYPE_BLOB) return { type: oracledb.BUFFER };
  return undefined;
}

/** A number as text with a digit before the point (".5" → "0.5"). */
export const numberText = (s: string) => s.replace(/^(-?)\./, '$10.');

/** One transaction's statements, values bound by name; rows as objects or arrays. */
export class Db {
  constructor(readonly connection: oracledb.Connection) {}

  private execute<T>(text: string, binds: Record<string, unknown> | Params, outFormat: number): Promise<oracledb.Result<T>> {
    const b = binds instanceof Params ? binds.binds : binds;
    return this.connection.execute<T>(text, b as oracledb.BindParameters, { outFormat, fetchTypeHandler });
  }

  /** Rows as objects (names as the query writes them: quote the aliases). */
  async rows<T>(text: string, binds: Record<string, unknown> | Params = {}): Promise<T[]> {
    return (await this.execute<T>(text, binds, oracledb.OUT_FORMAT_OBJECT)).rows ?? [];
  }

  /** Rows as arrays, and the names of the columns. */
  async arrays(text: string, binds: Record<string, unknown> | Params = {}): Promise<{ rows: unknown[][]; columns: string[] }> {
    const result = await this.execute<unknown[]>(text, binds, oracledb.OUT_FORMAT_ARRAY);
    return { rows: result.rows ?? [], columns: (result.metaData ?? []).map((m) => m.name) };
  }

  /** Runs a statement (or PL/SQL block); returns the rows it changed. */
  async run(text: string, binds: Record<string, unknown> | Params = {}): Promise<number> {
    return (await this.execute(text, binds, oracledb.OUT_FORMAT_ARRAY)).rowsAffected ?? 0;
  }

  /** Runs a statement with out binds; returns them (DML RETURNING: arrays, one value per row). */
  async call<T = Record<string, unknown>>(text: string, binds: Record<string, unknown>): Promise<{ out: T; warning: unknown }> {
    const result = await this.connection.execute(text, binds as oracledb.BindParameters, { fetchTypeHandler });
    return { out: (result.outBinds ?? {}) as T, warning: result.warning };
  }
}
