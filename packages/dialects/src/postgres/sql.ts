import type pg from 'pg';
import { DialectError, type SqlFilter, type SqlValue, type TableRef } from '../types';

export const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
export const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;
export const tableName = (t: TableRef) => (t.schema ? `${quote(t.schema)}.${quote(t.name)}` : quote(t.name));

/** A value as the driver binds it: bytes as Buffer (other Uint8Arrays would be sent as JSON). */
export function bindable(v: unknown): unknown {
  if (v instanceof Uint8Array && !Buffer.isBuffer(v)) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  return v;
}

/**
 * Collects the values of one statement and hands out their placeholders ($1, $2, ...), so SQL
 * pieces can be joined in any order.
 */
export class Params {
  readonly values: unknown[] = [];
  add(value: SqlValue | unknown): string {
    this.values.push(bindable(value));
    return `$${this.values.length}`;
  }
  /**
   * The filter in parentheses with its values bound; on lines of its own, so a trailing --
   * comment cannot swallow the parenthesis.
   */
  filter(f: SqlFilter): string {
    // A "$1" the admin wrote would silently take one of the variables' values.
    if (f.sql.some((piece) => /\$\d/.test(piece))) {
      throw new DialectError('filter_invalid', 'The filter contains a placeholder ($1, ...): use {{variables}} instead');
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

/**
 * A statement on the extended protocol: one statement only, even without values (the simple
 * protocol would run "1; DELETE ..." in a filter).
 */
export function query(text: string, values: unknown[] = [], rowMode?: 'array'): pg.QueryConfig {
  return { text, values, queryMode: 'extended', ...(rowMode && { rowMode }) } as pg.QueryConfig;
}

/** PostgreSQL's error fields (pg's DatabaseError). */
export interface PgError {
  code?: string;
  message: string;
  detail?: string;
}
export const pgCode = (err: unknown): string | undefined => {
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
};

/**
 * Errors of a statement that contains the admin's SQL (filter, query): syntax, unknown names,
 * types, parameters (class 42, 22, 0A, 2B, 25006 read-only, 08P01 wrong number of values).
 */
export function isSqlError(err: unknown): boolean {
  const code = pgCode(err);
  if (code === undefined) return err instanceof TypeError || err instanceof RangeError;
  return /^(42|22|0A|2B|21)/.test(code) || code === '25006' || code === '08P01' || code === '42P18';
}

/** A readable message for what the admin has to fix. */
export function explain(err: unknown, target: string, user: string): DialectError {
  if (err instanceof DialectError) return err;
  const code = pgCode(err);
  const message = (err as Error).message ?? String(err);
  switch (code) {
    case '28P01':
    case '28000':
      return new DialectError('db_access', `PostgreSQL refused user ${user} at ${target}: check DB_USER and DB_PASSWORD (${message}).`, { cause: err });
    case '3D000':
      return new DialectError('db_not_found', `The database of ${target} does not exist: check DB_NAME (${message}).`, { cause: err });
    case '42501':
      return new DialectError('db_access', `User ${user} lacks a permission: ${message}. docs/configuration.md lists the permissions sync-link needs.`, { cause: err });
    case 'ECONNREFUSED':
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
    case 'ETIMEDOUT':
    case 'EHOSTUNREACH':
      return new DialectError('db_unavailable', `Cannot reach PostgreSQL at ${target} (${code}): check DB_HOST and DB_PORT, and that the database server runs.`, { cause: err });
  }
  if (/timeout exceeded when trying to connect|Connection terminated/i.test(message)) {
    return new DialectError('db_unavailable', `Cannot reach PostgreSQL at ${target}: ${message}`, { cause: err });
  }
  return new DialectError('db_unavailable', `PostgreSQL at ${target}: ${message}`, { cause: err });
}
