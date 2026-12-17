import type { LogicalType } from '@sync-link/protocol';

/** A column's type as sys.columns describes it (alias types already resolved to their system type). */
export interface MssqlColumnType {
  /** System type name: int, nvarchar, decimal, datetime2, ... */
  type: string;
  /** In bytes; -1 for (max). */
  maxLength: number;
  precision: number;
  scale: number;
}

/** The type as SQL Server writes it in DDL: nvarchar(50), decimal(10,2), datetime2(0), varbinary(max), ... */
export function mssqlDeclaration({ type, maxLength, precision, scale }: MssqlColumnType): string {
  const t = type.toLowerCase();
  const length = (bytesPerChar: number) => (maxLength === -1 ? 'max' : String(maxLength / bytesPerChar));
  switch (t) {
    case 'varchar':
    case 'char':
    case 'varbinary':
    case 'binary':
      return `${t}(${length(1)})`;
    case 'nvarchar':
    case 'nchar':
      return `${t}(${length(2)})`;
    case 'decimal':
    case 'numeric':
      return `${t}(${precision},${scale})`;
    case 'datetime2':
    case 'datetimeoffset':
    case 'time':
      return `${t}(${scale})`;
    case 'float':
      // float(24) is real; float(53) the default.
      return precision === 24 ? 'real' : 'float';
    default:
      return t;
  }
}

/**
 * Maps a SQL Server column type (as `mssqlDeclaration` writes it, e.g. "nvarchar(50)",
 * "decimal(10,2)", "datetime2(0)", "varchar(max)") to a logical type. Returns null for types
 * devices cannot hold (sql_variant, spatial types, hierarchyid, ...).
 *
 * money is decimal(19,4), smallmoney decimal(10,4). rowversion (timestamp) is binary: the database
 * sets it on every write, so it is read-only (generated). xml is text.
 */
export function mssqlLogicalType(declaration: string): LogicalType | null {
  const type = declaration.trim().toLowerCase();
  const base = /^[a-z0-9_]+/.exec(type)?.[0] ?? '';
  const args = /^[a-z0-9_]+\s*\(\s*(\d+|max)\s*(?:,\s*(\d+)\s*)?\)/.exec(type);
  const max = args?.[1] === 'max';
  const n1 = args?.[1] !== undefined && !max ? Number(args[1]) : undefined;
  const n2 = args?.[2] !== undefined ? Number(args[2]) : undefined;

  switch (base) {
    case 'bit':
      return { kind: 'bool' };
    case 'tinyint':
    case 'smallint':
    case 'int':
      return { kind: 'int32' };
    case 'bigint':
      return { kind: 'int64' };
    case 'real':
    case 'float':
      return { kind: 'float' };
    case 'decimal':
    case 'numeric':
      return { kind: 'decimal', precision: n1 ?? 18, scale: n2 ?? 0 };
    case 'money':
      return { kind: 'decimal', precision: 19, scale: 4 };
    case 'smallmoney':
      return { kind: 'decimal', precision: 10, scale: 4 };
    case 'date':
      return { kind: 'date' };
    case 'datetime':
    case 'datetime2':
    case 'smalldatetime':
    case 'datetimeoffset':
      return { kind: 'datetime' };
    case 'time':
      return { kind: 'time' };
    case 'char':
    case 'varchar':
    case 'nchar':
    case 'nvarchar':
      return n1 !== undefined ? { kind: 'string', maxLength: n1 } : { kind: 'text' };
    case 'sysname':
      return { kind: 'string', maxLength: 128 };
    case 'text':
    case 'ntext':
    case 'xml':
      return { kind: 'text' };
    case 'uniqueidentifier':
      return { kind: 'guid' };
    case 'binary':
    case 'varbinary':
    case 'image':
    case 'timestamp':
    case 'rowversion':
      return { kind: 'binary' };
  }
  return null;
}
