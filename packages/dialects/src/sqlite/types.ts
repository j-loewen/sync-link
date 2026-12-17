import type { LogicalType } from '@sync-link/protocol';

/**
 * Maps a declared SQLite column type to a logical type. SQLite accepts any type name, so this
 * reads the name the way schemas written for other databases use it, then falls back to
 * SQLite's own affinity rules (https://sqlite.org/datatype3.html#determination_of_column_affinity).
 * Returns null for a column without a declared type: it can hold anything.
 */
export function sqliteLogicalType(declared: string): LogicalType | null {
  const decl = declared.trim().toUpperCase();
  if (decl === '') return null;
  const base = decl.replace(/\s*\(.*$/, '').trim();
  const args = /\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/.exec(decl);
  const n1 = args?.[1] !== undefined ? Number(args[1]) : undefined;
  const n2 = args?.[2] !== undefined ? Number(args[2]) : undefined;

  switch (base) {
    case 'BOOLEAN':
    case 'BOOL':
    case 'BIT':
      return { kind: 'bool' };
    case 'UUID':
    case 'GUID':
    case 'UNIQUEIDENTIFIER':
      return { kind: 'guid' };
    case 'DATE':
      return { kind: 'date' };
    case 'DATETIME':
    case 'DATETIME2':
    case 'TIMESTAMP':
    case 'TIMESTAMPTZ':
    case 'TIMESTAMP WITH TIME ZONE':
    case 'TIMESTAMP WITHOUT TIME ZONE':
      return { kind: 'datetime' };
    case 'TIME':
    case 'TIME WITHOUT TIME ZONE':
      return { kind: 'time' };
    case 'TINYINT':
    case 'SMALLINT':
    case 'MEDIUMINT':
    case 'INT2':
    case 'INT4':
    case 'INT':
      return { kind: 'int32' };
    case 'INTEGER':
    case 'BIGINT':
    case 'INT8':
    case 'UNSIGNED BIG INT':
      return { kind: 'int64' };
    case 'DECIMAL':
    case 'NUMERIC':
    case 'NUMBER':
      return { kind: 'decimal', ...(n1 !== undefined && { precision: n1 }), ...(n2 !== undefined && { scale: n2 }) };
    case 'MONEY':
      return { kind: 'decimal', precision: 19, scale: 4 };
    case 'REAL':
    case 'FLOAT':
    case 'DOUBLE':
    case 'DOUBLE PRECISION':
      return { kind: 'float' };
    // SQLite's rules would give JSON numeric affinity, but JSON columns hold text.
    case 'JSON':
      return { kind: 'text' };
    // SQLite's binary JSON format.
    case 'JSONB':
    case 'BLOB':
    case 'BINARY':
    case 'VARBINARY':
    case 'BYTEA':
      return { kind: 'binary' };
  }
  // Text types: a length makes them string(n), else text.
  if (/CHAR|CLOB|TEXT/.test(base)) {
    return n1 !== undefined && n1 > 0 && !/CLOB|TEXT/.test(base) ? { kind: 'string', maxLength: n1 } : { kind: 'text' };
  }
  // SQLite's affinity rules for anything else.
  if (base.includes('INT')) return { kind: 'int64' };
  if (base.includes('BLOB')) return { kind: 'binary' };
  if (/REAL|FLOA|DOUB/.test(base)) return { kind: 'float' };
  return { kind: 'decimal' };
}
