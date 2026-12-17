import type { DbColumn, DbTable, LogicalType, ProfileTable, PublishedSoftDelete, SoftDeleteSetting, WireValue } from '@sync-link/protocol';

/**
 * Soft delete: rows with a certain value in a column count as deleted. Devices do not get them, and
 * a row a device deletes gets the value instead of being removed. The database's setting applies to
 * the tables of a profile that have the column; a table can have its own column or value, or none.
 * The direction does not matter: devices that only read a table do not get its deleted rows either.
 */

export interface SoftDeleteProblem {
  /** soft_delete_column: the column is missing or cannot be used; soft_delete_value: the value does not fit its type. */
  code: 'soft_delete_column' | 'soft_delete_value';
  column: string;
  value: string;
}

export interface ResolvedSoftDelete {
  /** What applies to the table; null: deleted rows are removed. */
  softDelete: PublishedSoftDelete | null;
  problem: SoftDeleteProblem | null;
}

const NONE: ResolvedSoftDelete = { softDelete: null, problem: null };

/** What a table of a profile does with deleted rows, given the database's setting. */
export function resolveSoftDelete(table: Pick<ProfileTable, 'softDelete'>, dbTable: DbTable, setting: SoftDeleteSetting | null): ResolvedSoftDelete {
  const own = table.softDelete;
  const mode = own?.mode ?? 'default';
  if (mode === 'off' || (mode === 'default' && !setting?.enabled)) return NONE;
  const name = ((mode === 'on' ? own?.column : null) ?? setting?.column ?? '').trim();
  const text = ((mode === 'on' ? own?.value : null) ?? setting?.value ?? '').trim();
  const column = findColumn(dbTable, name);
  // The database's setting is for the tables that have the column.
  if (!column && mode === 'default') return NONE;
  const problem = (code: SoftDeleteProblem['code']): ResolvedSoftDelete => ({ softDelete: null, problem: { code, column: name, value: text } });
  if (!column || !canMarkDeleted(dbTable, column)) return problem('soft_delete_column');
  const value = parseValue(column.type!, text);
  if (value === undefined) return problem('soft_delete_value');
  const live = liveValue(column, value);
  return { softDelete: { column: column.name, type: column.type!, value, ...(live !== undefined && { live }) }, problem: null };
}

/** A column by its name in any case, the exact name first. */
export const findColumn = (table: DbTable, name: string): DbColumn | undefined =>
  table.columns.find((c) => c.name === name) ?? table.columns.find((c) => c.name.toLowerCase() === name.toLowerCase());

const MARKERS = new Set<LogicalType['kind']>(['bool', 'int32', 'int64', 'decimal', 'float', 'string', 'text']);

/** Whether a column can say that a row is deleted: written by sync-link, with a value to compare with. */
export const canMarkDeleted = (table: DbTable, c: DbColumn): boolean =>
  c.type !== null && MARKERS.has(c.type.kind) && !c.generated && !c.autoIncrement && !table.primaryKey.includes(c.name);

/** The admin's text as a value of the column's type; undefined when it does not fit. */
function parseValue(type: LogicalType, text: string): WireValue | undefined {
  if (text === '') return undefined;
  switch (type.kind) {
    case 'bool':
      if (/^(1|true)$/i.test(text)) return true;
      return /^(0|false)$/i.test(text) ? false : undefined;
    case 'int32':
    case 'int64':
      return /^-?\d+$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : undefined;
    case 'float':
      return /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : undefined;
    case 'decimal':
      return /^-?\d+(\.\d+)?$/.test(text) ? text : undefined;
    case 'string':
      return text.length <= type.maxLength ? text : undefined;
    case 'text':
      return text;
    default:
      return undefined;
  }
}

/**
 * The value of a row that is not deleted, for a device that inserts a row again whose key a deleted
 * row still has: the column's default, else what the type suggests. Undefined when it is not clear.
 */
function liveValue(column: DbColumn, deleted: WireValue): WireValue | undefined {
  const text = defaultLiteral(column);
  const preset = text === null ? undefined : parseValue(column.type!, text);
  if (preset !== undefined && preset !== deleted) return preset;
  if (typeof deleted === 'boolean') return !deleted;
  if (column.nullable) return null;
  return typeof deleted === 'number' && deleted !== 0 ? 0 : undefined;
}

/** The literal of a column's default as the databases write it: 0, ((0)), ('0'), 'N'::bpchar; null for anything else. */
function defaultLiteral(column: DbColumn): string | null {
  let s = (column.default ?? '').trim();
  while (s.startsWith('(') && s.endsWith(')')) s = s.slice(1, -1).trim();
  const quoted = /^N?'((?:[^']|'')*)'(?:::.+)?$/is.exec(s);
  if (quoted) return quoted[1]!.replaceAll("''", "'").trim();
  // MySQL writes string defaults without quotes; only a single character is surely no function.
  return /^(-?\d+(\.\d+)?|true|false|\w)$/i.test(s) ? s : null;
}
