import sql from 'mssql';
import { DialectError, type SqlFilter, type SqlValue, type TableRef } from '../types';
import { mssqlDeclaration, type MssqlColumnType } from './types';

// bigint columns as bigint (tedious returns them as text), like the other adapters.
sql.valueHandler.set(sql.TYPES.BigInt, (v: unknown) => (v === null || v === undefined ? null : BigInt(v as string)));

export const quote = (name: string) => `[${name.replaceAll(']', ']]')}]`;
/** A table; without a schema the user's default schema finds it. */
export const tableName = (t: TableRef) => (t.schema === null ? quote(t.name) : `${quote(t.schema)}.${quote(t.name)}`);
/** An N'...' literal. */
export const literal = (s: string) => `N'${s.replaceAll("'", "''")}'`;

/** A value with the type the driver sends it as. */
export interface Bound {
  type: (() => sql.ISqlType) | sql.ISqlType;
  value: unknown;
}

/** A value as the driver binds it: text as nvarchar(max), integers as int or bigint, bytes as varbinary. */
export function bindable(v: unknown): Bound {
  if (v === null || v === undefined) return { type: sql.NVarChar(sql.MAX), value: null };
  if (typeof v === 'string') return { type: sql.NVarChar(sql.MAX), value: v };
  if (typeof v === 'boolean') return { type: sql.Bit, value: v };
  if (typeof v === 'bigint') return { type: sql.BigInt, value: v.toString() };
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return { type: v >= -2147483648 && v <= 2147483647 ? sql.Int : sql.BigInt, value: v };
    return { type: sql.Float, value: v };
  }
  if (v instanceof Uint8Array) return { type: sql.VarBinary(sql.MAX), value: Buffer.isBuffer(v) ? v : Buffer.from(v.buffer, v.byteOffset, v.byteLength) };
  if (v instanceof Date) return { type: sql.DateTime2(7), value: v };
  return { type: sql.NVarChar(sql.MAX), value: String(v) };
}

/** Collects the values of one statement as @p1, @p2, ... (sent with sp_executesql: never part of the SQL text). */
export class Params {
  readonly values: Bound[] = [];
  add(value: SqlValue | unknown): string {
    this.values.push(bindable(value));
    return `@p${this.values.length}`;
  }
  /** A value converted to a column's type (key comparisons: the column's collation and sort order apply). */
  typed(value: unknown, type: MssqlColumnType | undefined): string {
    const p = this.add(value);
    return type ? `CAST(${p} AS ${comparable(type)})` : p;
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
    return `(${condition} AND (${column} IS NULL OR ${column} <> ${this.add(w.value)}))`;
  }
}

/** A type to convert a bound value to for comparing it with a column: strings of any length, the column's own type otherwise. */
function comparable(type: MssqlColumnType): string {
  const t = type.type.toLowerCase();
  if (t === 'char' || t === 'varchar' || t === 'text') return 'varchar(max)';
  if (t === 'nchar' || t === 'nvarchar' || t === 'ntext' || t === 'sysname') return 'nvarchar(max)';
  if (t === 'binary' || t === 'varbinary' || t === 'image' || t === 'timestamp') return 'varbinary(max)';
  return mssqlDeclaration(type);
}

/** What `scan` found outside string literals, quoted names and comments. */
interface Scan {
  /** Lowest parenthesis depth reached (negative: a ")" closes more than the text opened). */
  lowest: number;
  depth: number;
  semicolon: boolean;
  /** A @variable (not an @@function): it would take the place of sync-link's parameters. */
  variable: boolean;
  /** An unterminated literal, quoted name or comment. */
  open: boolean;
}

/** Scans T-SQL: '...' and N'...' literals, "..." and [...] names, -- and (nested) /* *\/ comments. */
export function scan(text: string): Scan {
  const s: Scan = { lowest: 0, depth: 0, semicolon: false, variable: false, open: false };
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      i++;
      let closed = false;
      while (i < text.length) {
        if (text[i] === close) {
          if (text[i + 1] === close) i += 2;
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
      let nesting = 1;
      i += 2;
      while (i < text.length && nesting > 0) {
        if (text[i] === '/' && text[i + 1] === '*') {
          nesting++;
          i += 2;
        } else if (text[i] === '*' && text[i + 1] === '/') {
          nesting--;
          i += 2;
        } else i++;
      }
      if (nesting > 0) s.open = true;
    } else {
      if (ch === '(') s.depth++;
      else if (ch === ')') s.lowest = Math.min(s.lowest, --s.depth);
      else if (ch === ';') s.semicolon = true;
      else if (ch === '@') {
        if (text[i + 1] === '@') i++;
        else if (/[\p{L}_#$\d]/u.test(text[i + 1] ?? '')) s.variable = true;
      }
      i++;
    }
  }
  return s;
}

/**
 * Checks a filter or query for text that would end sync-link's parentheses around it: T-SQL needs
 * no ";" between statements, so a ")" that closes them early could start a second statement.
 */
export function checkEnclosed(text: string, code: 'filter_invalid' | 'query_invalid', what: string) {
  const s = scan(text);
  if (s.open) throw new DialectError(code, `The ${what} has an unterminated string, quoted name or comment`);
  if (s.lowest < 0 || s.depth !== 0) throw new DialectError(code, `The ${what} has unbalanced parentheses`);
  if (s.semicolon) throw new DialectError(code, `The ${what} contains a ";": it must be one ${what === 'query' ? 'SELECT' : 'condition'}`);
  if (s.variable) throw new DialectError(code, `The ${what} contains a @variable${what === 'filter' ? ': use {{variables}} instead' : ''}`);
}

/** Errors SQL Server sends after the one that tells: the statement was terminated, the trigger ended the transaction. */
const FOLLOW_UPS = new Set([3621, 3609, 266]);
const rawNumber = (err: unknown): number | undefined => {
  const n = (err as { number?: unknown }).number;
  return typeof n === 'number' ? n : undefined;
};
/**
 * The error that tells what went wrong: the driver reports the last of a statement's errors, and
 * after a refused write that is often only "The statement has been terminated".
 */
export function rootError(err: unknown): unknown {
  const preceding = (err as { precedingErrors?: unknown[] }).precedingErrors;
  if (!Array.isArray(preceding) || preceding.length === 0 || !FOLLOW_UPS.has(rawNumber(err) ?? -1)) return err;
  return preceding.find((e) => !FOLLOW_UPS.has(rawNumber(e) ?? -1)) ?? err;
}
/** The message of the error that tells. */
export const messageOf = (err: unknown): string => ((rootError(err) as Error).message ?? String(err));

/** SQL Server's error number of a failed statement (of the error that tells). */
export const errno = (error: unknown): number | undefined => {
  const err = rootError(error);
  const e = err as { number?: unknown; originalError?: { number?: unknown; info?: { number?: unknown } } };
  const n = e.number ?? e.originalError?.number ?? e.originalError?.info?.number;
  return typeof n === 'number' ? n : undefined;
};
/** The error's severity (11-16: the statement's fault; 17+: the server's). */
const severity = (error: unknown): number | undefined => {
  const e = rootError(error) as { class?: unknown; originalError?: { class?: unknown; info?: { class?: unknown } } };
  const c = e.class ?? e.originalError?.class ?? e.originalError?.info?.class;
  return typeof c === 'number' ? c : typeof c === 'string' && c !== '' ? Number(c) : undefined;
};
const code = (err: unknown): string | undefined => {
  const e = err as { code?: unknown; originalError?: { code?: unknown } };
  const c = e.code ?? e.originalError?.code;
  return typeof c === 'string' ? c : undefined;
};

/** The driver's request timeout (no number: the driver cancelled the statement). */
export const isTimeout = (err: unknown) => errno(err) === undefined && code(err) === 'ETIMEOUT';

/** Waits and conflicts with other writers: the database's state, not the statement's fault. */
export const CONTENTION_ERRORS = new Set([1205, 1222, 3960, 3961, 1204]);

/** Access denied: to an object, a statement, a schema. */
const PERMISSION_ERRORS = new Set([229, 230, 262, 297, 300, 916, 1088, 2760, 15151, 15247, 4064]);

/**
 * Errors of a statement that contains the admin's SQL (filter, query): syntax, unknown names,
 * types, conversions (severity 15 and 16, except waits and permissions).
 */
export function isSqlError(err: unknown): boolean {
  const n = errno(err);
  if (n === undefined) return err instanceof TypeError || err instanceof RangeError;
  if (PERMISSION_ERRORS.has(n) || CONTENTION_ERRORS.has(n)) return false;
  const c = severity(err);
  return c === undefined || (c >= 11 && c <= 16);
}

/** A readable message for what the admin has to fix. */
export function explain(err: unknown, target: string, user: string): DialectError {
  if (err instanceof DialectError) return err;
  const n = errno(err);
  const c = code(err);
  const message = messageOf(err);
  if (n === 4060 || /Cannot open database/i.test(message)) {
    return new DialectError('db_not_found', `The database of ${target} does not exist or user ${user} may not open it: check DB_NAME (${message}).`, { cause: err });
  }
  if (n === 18456 || (c === 'ELOGIN' && /login failed/i.test(message))) {
    return new DialectError('db_access', `SQL Server refused user ${user} at ${target}: check DB_USER and DB_PASSWORD (${message}).`, { cause: err });
  }
  if (n !== undefined && PERMISSION_ERRORS.has(n)) {
    return new DialectError('db_access', `User ${user} lacks a permission: ${message}. docs/databases.md lists the permissions sync-link needs.`, { cause: err });
  }
  if (/certificate|self[- ]signed|SSL|TLS/i.test(message) && (c === 'ESOCKET' || c === 'ELOGIN' || n === undefined)) {
    return new DialectError(
      'db_unavailable',
      `The encrypted connection to SQL Server at ${target} failed: ${message}. With a self-signed server certificate set DB_SSL=no-verify; DB_SSL=off connects without encryption.`,
      { cause: err },
    );
  }
  if (c === 'ESOCKET' || c === 'ETIMEOUT' || c === 'EINSTLOOKUP' || c === 'ECONNCLOSED' || c === 'ENOTOPEN') {
    return new DialectError('db_unavailable', `Cannot reach SQL Server at ${target} (${c}): check DB_HOST and DB_PORT, and that the database server runs. ${message}`, { cause: err });
  }
  if (n === 1222) return new DialectError('db_unavailable', `SQL Server at ${target}: a lock wait took too long (another transaction holds the rows): ${message}`, { cause: err });
  if (n === 1205) return new DialectError('db_unavailable', `SQL Server at ${target}: deadlock with another transaction, try again: ${message}`, { cause: err });
  return new DialectError('db_unavailable', `SQL Server at ${target}: ${message}`, { cause: err });
}

/** How a value of a column is read: exact decimals, dates and times as text (the driver would round them, or make them Dates). */
export function readExpr(expr: string, type: MssqlColumnType | undefined): string {
  switch (type?.type.toLowerCase()) {
    case 'decimal':
    case 'numeric':
      return `CONVERT(varchar(48), ${expr})`;
    case 'money':
    case 'smallmoney':
      return `CONVERT(varchar(48), ${expr}, 2)`;
    case 'datetime':
    case 'datetime2':
    case 'smalldatetime':
      return `CONVERT(varchar(33), ${expr}, 126)`;
    case 'datetimeoffset':
      return `CONVERT(varchar(40), SWITCHOFFSET(${expr}, '+00:00'), 127)`;
    case 'date':
      return `CONVERT(char(10), ${expr}, 23)`;
    case 'time':
      return `CONVERT(varchar(16), ${expr}, 121)`;
    default:
      return expr;
  }
}

/** The columns of a table: name (as stored) → type. */
export type ColumnTypes = Map<string, MssqlColumnType>;
/** A column's type, by name in any case (SQL Server's names are case-insensitive in most databases). */
export function columnType(types: ColumnTypes, name: string): MssqlColumnType | undefined {
  return types.get(name) ?? [...types.entries()].find(([n]) => n.toLowerCase() === name.toLowerCase())?.[1];
}

/** One transaction's statements: values bound by name (sp_executesql), rows as objects or arrays. */
export class Db {
  constructor(
    private readonly tx: sql.Transaction,
    /** Milliseconds a statement may run; undefined: the pool's. */
    readonly timeout?: number,
  ) {}

  private request(values: Bound[]): sql.Request {
    const R = sql.Request as unknown as new (parent: sql.Transaction, overrides?: { requestTimeout?: number }) => sql.Request;
    const r = new R(this.tx, this.timeout === undefined ? undefined : { requestTimeout: this.timeout });
    values.forEach((v, i) => r.input(`p${i + 1}`, v.type, v.value));
    return r;
  }

  /** Rows of the last result set, as objects. Without values the text is sent as a batch. */
  async rows<T>(text: string, values: Bound[] | Params = []): Promise<T[]> {
    const bound = values instanceof Params ? values.values : values;
    const r = this.request(bound);
    const result = bound.length > 0 ? await r.query(text) : await r.batch(text);
    const sets = result.recordsets as unknown as T[][];
    return sets[sets.length - 1] ?? [];
  }

  /** Rows of every result set, as objects (one round trip for several statements). Without values the text is sent as a batch. */
  async sets(text: string, values: Bound[] | Params = []): Promise<Record<string, unknown>[][]> {
    const bound = values instanceof Params ? values.values : values;
    const r = this.request(bound);
    const result = bound.length > 0 ? await r.query(text) : await r.batch(text);
    return result.recordsets as unknown as Record<string, unknown>[][];
  }

  /** Rows of the last result set as arrays, and its column names. */
  async arrays(text: string, values: Bound[] | Params = []): Promise<{ rows: unknown[][]; columns: string[] }> {
    const bound = values instanceof Params ? values.values : values;
    const r = this.request(bound);
    r.arrayRowMode = true;
    // query, not batch: only query returns the column names.
    const result = (await r.query(text)) as unknown as {
      recordsets: unknown[][][];
      columns?: { name: string }[][];
    };
    const index = result.recordsets.length - 1;
    return { rows: result.recordsets[index] ?? [], columns: (result.columns?.[index] ?? []).map((c) => c.name) };
  }

  /** Runs statements; returns the rows they changed. */
  async run(text: string, values: Bound[] | Params = []): Promise<number> {
    const bound = values instanceof Params ? values.values : values;
    const r = this.request(bound);
    const result = bound.length > 0 ? await r.query(text) : await r.batch(text);
    return result.rowsAffected.reduce((a, b) => a + b, 0);
  }
}

/** Values for a statement without a Params object: [v1, v2] as @p1, @p2. */
export const values = (...vs: unknown[]): Bound[] => vs.map(bindable);
