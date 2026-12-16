import type { LogicalType } from '@sync-link/protocol';

/** A column's type as ALL_TAB_COLS describes it. */
export interface OracleColumnType {
  /** DATA_TYPE: NUMBER, VARCHAR2, DATE, TIMESTAMP(6), TIMESTAMP(6) WITH TIME ZONE, CLOB, ... */
  type: string;
  /** Characters (CHAR_LENGTH) for character types, bytes (DATA_LENGTH) for RAW. */
  length: number;
  /** CHAR_USED: C (character length semantics) or B (bytes); null for other types. */
  charUsed: string | null;
  /** DATA_PRECISION: null for NUMBER without one. */
  precision: number | null;
  /** DATA_SCALE: null for NUMBER without precision and scale (any number). */
  scale: number | null;
}

/** The type as Oracle writes it in DDL: NUMBER(10,2), VARCHAR2(50 CHAR), TIMESTAMP(3), RAW(16), INTEGER, ... */
export function oracleDeclaration({ type, length, charUsed, precision, scale }: OracleColumnType): string {
  const t = type.toUpperCase();
  switch (t) {
    case 'NUMBER':
      if (precision === null) return scale === null ? 'NUMBER' : scale === 0 ? 'INTEGER' : `NUMBER(*,${scale})`;
      return scale ? `NUMBER(${precision},${scale})` : `NUMBER(${precision})`;
    case 'FLOAT':
      return precision === null || precision === 126 ? 'FLOAT' : `FLOAT(${precision})`;
    case 'VARCHAR2':
    case 'CHAR':
      return `${t}(${length} ${charUsed === 'B' ? 'BYTE' : 'CHAR'})`;
    case 'NVARCHAR2':
    case 'NCHAR':
      return `${t}(${length})`;
    case 'RAW':
      return `RAW(${length})`;
    default:
      // DATE, TIMESTAMP(n) [WITH [LOCAL] TIME ZONE], CLOB, BLOB, BINARY_DOUBLE, ...
      return t;
  }
}

/** The kind of value a column holds, for reading and writing it exactly. */
export type ValueKind = 'int' | 'bigint' | 'decimal' | 'number' | 'date' | 'timestamp' | 'timestamptz' | 'timestampltz' | 'char' | 'binary' | 'lob' | 'other';

export function valueKind(t: OracleColumnType | undefined): ValueKind {
  if (!t) return 'other';
  const type = t.type.toUpperCase();
  if (type === 'NUMBER') {
    if (t.scale === 0 && t.precision !== null && t.precision <= 9) return 'int';
    if (t.scale === 0 && t.precision !== null && t.precision <= 18) return 'bigint';
    return t.precision === null && t.scale === null ? 'number' : 'decimal';
  }
  if (type === 'DATE') return 'date';
  if (/^TIMESTAMP\(\d\) WITH LOCAL TIME ZONE$/.test(type)) return 'timestampltz';
  if (/^TIMESTAMP\(\d\) WITH TIME ZONE$/.test(type)) return 'timestamptz';
  if (/^TIMESTAMP\(\d\)$/.test(type)) return 'timestamp';
  if (type === 'CHAR' || type === 'NCHAR') return 'char';
  if (type === 'RAW' || type === 'BLOB' || type === 'LONG RAW') return 'binary';
  if (type === 'CLOB' || type === 'NCLOB') return 'lob';
  return 'other';
}

/** Digits after the second of TIMESTAMP(n) types; 0 for others. */
export const fractionDigits = (t: OracleColumnType | undefined): number => Number(/^TIMESTAMP\((\d)\)/i.exec(t?.type ?? '')?.[1] ?? 0);

/**
 * Maps an Oracle column type (as `oracleDeclaration` writes it, e.g. "NUMBER(10,2)",
 * "VARCHAR2(50 CHAR)", "TIMESTAMP(6) WITH TIME ZONE") to a logical type. Returns null for types
 * devices cannot hold (INTERVAL, ROWID, XMLTYPE, JSON, VECTOR, BFILE, object types, ...).
 *
 * NUMBER(p) is int32 up to 9 digits, int64 up to 18, beyond that decimal(p,0); NUMBER(p,s) is
 * decimal(p,s); NUMBER without precision any decimal. DATE has a time of day: datetime.
 * There is no guid type: GUIDs are text (VARCHAR2(36)) or bytes (RAW(16)).
 */
export function oracleLogicalType(declaration: string): LogicalType | null {
  const d = declaration.trim().toUpperCase().replace(/\s+/g, ' ');
  let m = /^NUMBER\((\d+)(?:,(-?\d+))?\)$/.exec(d);
  if (m) {
    const p = Number(m[1]);
    const s = m[2] === undefined ? 0 : Number(m[2]);
    if (s === 0 && p <= 9) return { kind: 'int32' };
    if (s === 0 && p <= 18) return { kind: 'int64' };
    if (s < 0) return { kind: 'decimal', precision: p - s, scale: 0 };
    return { kind: 'decimal', precision: Math.max(p, s), scale: s };
  }
  if (d === 'NUMBER') return { kind: 'decimal' };
  if (d === 'INTEGER') return { kind: 'decimal', precision: 38, scale: 0 };
  m = /^NUMBER\(\*,(\d+)\)$/.exec(d);
  if (m) return { kind: 'decimal', precision: 38, scale: Number(m[1]) };
  if (/^FLOAT(\(\d+\))?$/.test(d) || d === 'BINARY_FLOAT' || d === 'BINARY_DOUBLE') return { kind: 'float' };
  m = /^N?(?:VAR)?CHAR2?\((\d+)(?: (?:CHAR|BYTE))?\)$/.exec(d);
  if (m && /^(VARCHAR2|NVARCHAR2|CHAR|NCHAR)\(/.test(d)) return { kind: 'string', maxLength: Number(m[1]) };
  if (d === 'CLOB' || d === 'NCLOB' || d === 'LONG') return { kind: 'text' };
  if (d === 'DATE' || /^TIMESTAMP\(\d\)( WITH (LOCAL )?TIME ZONE)?$/.test(d)) return { kind: 'datetime' };
  if (/^RAW\(\d+\)$/.test(d) || d === 'BLOB' || d === 'LONG RAW') return { kind: 'binary' };
  if (d === 'BOOLEAN') return { kind: 'bool' };
  return null;
}
