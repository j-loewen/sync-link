import type { LogicalType } from '@sync-link/protocol';

/**
 * Maps a PostgreSQL column type (`format_type()` of the column, or of a domain's base type) to a
 * logical type. Returns null for types devices cannot hold (arrays, ranges, geometry, intervals,
 * times with a zone, ...).
 * `kind` is pg_type.typtype: e (enum) is text; other non-base types are not supported.
 */
export function postgresLogicalType(formatted: string, kind = 'b'): LogicalType | null {
  if (kind === 'e') return { kind: 'text' };
  if (kind !== 'b' || formatted.endsWith('[]')) return null;
  const type = formatted.trim().toLowerCase();
  const args = /\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/.exec(type);
  const n1 = args?.[1] !== undefined ? Number(args[1]) : undefined;
  const n2 = args?.[2] !== undefined ? Number(args[2]) : undefined;
  const base = type.replace(/\s*\(.*?\)/, '').trim();

  switch (base) {
    case 'boolean':
      return { kind: 'bool' };
    case 'smallint':
    case 'integer':
      return { kind: 'int32' };
    case 'bigint':
      return { kind: 'int64' };
    case 'real':
    case 'double precision':
      return { kind: 'float' };
    case 'numeric':
      return { kind: 'decimal', ...(n1 !== undefined && { precision: n1 }), ...(n2 !== undefined && { scale: n2 }) };
    case 'money':
      return { kind: 'decimal', precision: 19, scale: 2 };
    case 'uuid':
      return { kind: 'guid' };
    case 'date':
      return { kind: 'date' };
    case 'timestamp without time zone':
    case 'timestamp with time zone':
      return { kind: 'datetime' };
    case 'time without time zone':
      return { kind: 'time' };
    case 'character varying':
    case 'character':
    case 'bpchar':
      return n1 !== undefined ? { kind: 'string', maxLength: n1 } : { kind: 'text' };
    case 'text':
    case 'citext':
    case 'name':
    case 'json':
    case 'jsonb':
    case 'xml':
      return { kind: 'text' };
    case 'bytea':
      return { kind: 'binary' };
  }
  return null;
}
