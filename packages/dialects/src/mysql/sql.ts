import { DialectError, type SqlFilter, type SqlValue, type TableRef } from '../types';

export const quote = (name: string) => `\`${name.replaceAll('`', '``')}\``;
/** The tables of the connected database (TableRef.schema is null for MySQL). */
export const tableName = (t: TableRef) => quote(t.name);

/** A value as the driver binds it: bytes as Buffer, booleans as 1/0. */
export function bindable(v: unknown): unknown {
  if (v instanceof Uint8Array && !Buffer.isBuffer(v)) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  if (typeof v === 'boolean') return v ? 1 : 0;
  // A bigint as text: the server converts it exactly (the driver would send it as a double).
  if (typeof v === 'bigint') return v.toString();
  if (v === undefined) return null;
  return v;
}

/**
 * Collects the values of one statement in placeholder order. Statements with values run as
 * prepared statements: the server finds the placeholders (never in string literals), and one
 * statement is all it accepts.
 */
export class Params {
  readonly values: unknown[] = [];
  add(value: SqlValue | unknown): string {
    this.values.push(bindable(value));
    return '?';
  }
  /**
   * The filter in parentheses with its values bound; on lines of its own, so a trailing
   * comment cannot swallow the parenthesis.
   */
  filter(f: SqlFilter): string {
    // A "?" the admin wrote would take one of the variables' places.
    if (f.sql.some(hasPlaceholder)) {
      throw new DialectError('filter_invalid', 'The filter contains a placeholder (?): use {{variables}} instead');
    }
    let sql = f.sql[0] ?? '';
    for (let i = 1; i < f.sql.length; i++) sql += this.add(f.params[i - 1] ?? null) + f.sql[i];
    return this.without(`(\n${sql}\n)`, f.without);
  }
  private without(condition: string, w: SqlFilter['without']): string {
    if (!w) return condition;
    const column = quote(w.column);
    return `(${condition} AND (${column} IS NULL OR ${column} <> ${this.add(w.value)}))`;
  }
}

/** Whether SQL has a ? outside string literals, quoted names and comments. */
export function hasPlaceholder(sql: string): boolean {
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      i++;
      while (i < sql.length) {
        if (sql[i] === '\\' && ch !== '`') i += 2;
        else if (sql[i] === ch) {
          if (sql[i + 1] === ch) i += 2;
          else break;
        } else i++;
      }
      i++;
    } else if (ch === '#' || (ch === '-' && sql[i + 1] === '-' && /\s/.test(sql[i + 2] ?? ' '))) {
      while (i < sql.length && sql[i] !== '\n') i++;
    } else if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end < 0 ? sql.length : end + 2;
    } else if (ch === '?') {
      return true;
    } else i++;
  }
  return false;
}

/** MySQL's error fields (mysql2's errors). */
export interface MysqlError {
  errno?: number;
  code?: string;
  sqlState?: string;
  message: string;
}
export const errno = (err: unknown): number | undefined => {
  const n = (err as { errno?: unknown }).errno;
  return typeof n === 'number' ? n : undefined;
};
export const sqlState = (err: unknown): string | undefined => {
  const s = (err as { sqlState?: unknown }).sqlState;
  return typeof s === 'string' ? s : undefined;
};

/** Statement timeouts: MySQL's max_execution_time, MariaDB's max_statement_time. */
export const TIMEOUT_ERRORS = new Set([3024, 1969]);

/** Access denied: to the database, a table or column, a command. */
const PERMISSION_ERRORS = new Set([1044, 1142, 1143, 1227, 1370, 1419]);

/**
 * Errors of a statement that contains the admin's SQL (filter, query): syntax, unknown names,
 * types, values, parameters (SQLSTATE 42, 22, 21, 0A, 25 read-only; 1210 wrong number of values).
 */
export function isSqlError(err: unknown): boolean {
  const n = errno(err);
  if (n === undefined) return err instanceof TypeError || err instanceof RangeError;
  if (PERMISSION_ERRORS.has(n)) return false;
  const state = sqlState(err) ?? '';
  return /^(42|22|21|0A|25)/.test(state) || [1210, 1111, 1140, 1235, 1305, 1630, 1267, 1270, 1271, 1365, 1792].includes(n);
}

/** A readable message for what the admin has to fix. */
export function explain(err: unknown, target: string, user: string, product: string): DialectError {
  if (err instanceof DialectError) return err;
  const n = errno(err);
  const code = (err as { code?: unknown }).code;
  const message = (err as Error).message ?? String(err);
  switch (n) {
    case 1045:
      return new DialectError('db_access', `${product} refused user ${user} at ${target}: check DB_USER and DB_PASSWORD (${message}).`, { cause: err });
    case 1049:
      return new DialectError('db_not_found', `The database of ${target} does not exist: check DB_NAME (${message}).`, { cause: err });
    case 1419:
      return new DialectError(
        'db_access',
        `${product} refuses to create triggers for user ${user}: binary logging is on, so it needs the SUPER privilege or the server setting ` +
          `log_bin_trust_function_creators = 1 (docs/databases.md). ${message}`,
        { cause: err },
      );
  }
  if (code === 'AUTH_SWITCH_PLUGIN_ERROR') {
    // MariaDB on Windows answers a wrong password by asking for another sign-in method.
    return new DialectError('db_access', `${product} refused user ${user} at ${target}: check DB_USER and DB_PASSWORD (${message}).`, { cause: err });
  }
  if (n !== undefined && PERMISSION_ERRORS.has(n)) {
    return new DialectError('db_access', `User ${user} lacks a permission: ${message}. docs/databases.md lists the permissions sync-link needs.`, { cause: err });
  }
  if (typeof code === 'string' && ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ECONNRESET'].includes(code)) {
    return new DialectError('db_unavailable', `Cannot reach ${product} at ${target} (${code}): check DB_HOST and DB_PORT, and that the database server runs.`, { cause: err });
  }
  if (code === 'PROTOCOL_CONNECTION_LOST' || code === 'PROTOCOL_SEQUENCE_TIMEOUT') {
    return new DialectError('db_unavailable', `Lost the connection to ${product} at ${target}: ${message}`, { cause: err });
  }
  return new DialectError('db_unavailable', `${product} at ${target}: ${message}`, { cause: err });
}
