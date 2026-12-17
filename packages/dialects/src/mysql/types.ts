import type { LogicalType } from '@sync-link/protocol';

/**
 * Maps a MySQL/MariaDB column type (information_schema COLUMN_TYPE, e.g. "int(11) unsigned",
 * "decimal(10,2)", "tinyint(1)") to a logical type. Returns null for types devices cannot hold
 * (spatial types, bit fields, ...).
 *
 * tinyint(1) is how MySQL writes BOOLEAN, so it is bool. Unsigned integers that do not fit the
 * signed type of the same size move up (int unsigned is int64; bigint unsigned is decimal(20,0)).
 * TIME can also hold durations beyond a day: devices get those as text.
 * MariaDB's JSON is longtext with a check, so it is text like MySQL's json.
 */
export function mysqlLogicalType(columnType: string): LogicalType | null {
  const type = columnType.trim().toLowerCase();
  const unsigned = /\bunsigned\b/.test(type);
  const base = /^[a-z0-9_]+/.exec(type)?.[0] ?? '';
  const args = /^[a-z0-9_]+\s*\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/.exec(type);
  const n1 = args?.[1] !== undefined ? Number(args[1]) : undefined;
  const n2 = args?.[2] !== undefined ? Number(args[2]) : undefined;

  switch (base) {
    case 'bool':
    case 'boolean':
      return { kind: 'bool' };
    case 'tinyint':
      return n1 === 1 ? { kind: 'bool' } : { kind: 'int32' };
    case 'smallint':
    case 'mediumint':
    case 'year':
      return { kind: 'int32' };
    case 'int':
    case 'integer':
      return unsigned ? { kind: 'int64' } : { kind: 'int32' };
    case 'bigint':
      return unsigned ? { kind: 'decimal', precision: 20, scale: 0 } : { kind: 'int64' };
    case 'float':
    case 'double':
    case 'real':
      return { kind: 'float' };
    case 'decimal':
    case 'numeric':
    case 'dec':
    case 'fixed':
      return { kind: 'decimal', precision: n1 ?? 10, scale: n2 ?? 0 };
    case 'bit':
      return n1 === undefined || n1 === 1 ? { kind: 'bool' } : null;
    case 'date':
      return { kind: 'date' };
    case 'datetime':
    case 'timestamp':
      return { kind: 'datetime' };
    case 'time':
      return { kind: 'time' };
    case 'char':
    case 'varchar':
      return n1 !== undefined ? { kind: 'string', maxLength: n1 } : { kind: 'text' };
    case 'tinytext':
    case 'text':
    case 'mediumtext':
    case 'longtext':
    case 'json':
    case 'enum':
    case 'set':
      return { kind: 'text' };
    case 'uuid':
      return { kind: 'guid' };
    case 'binary':
    case 'varbinary':
    case 'tinyblob':
    case 'blob':
    case 'mediumblob':
    case 'longblob':
      return { kind: 'binary' };
  }
  return null;
}
