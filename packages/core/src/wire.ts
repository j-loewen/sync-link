import type { LogicalType, WireValue } from '@sync-link/protocol';

/**
 * Values on the wire, by logical type (docs/protocol.md, "Values"):
 * - string, text, date, datetime: string (datetime "YYYY-MM-DDTHH:MM:SS[.fff][Z|±hh:mm]", as stored)
 * - time: "HH:MM:SS[.fff]", without zeros at the end of the fraction
 * - int32, float: number; int64: number while it is a safe integer, else a decimal string
 * - decimal: string (exact)
 * - bool: true/false; guid: lower-case string; binary: base64
 * A value that does not fit its type (SQLite stores anything anywhere) is sent as a string.
 */
export function toWire(type: LogicalType, value: unknown): WireValue {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return base64(value);
  if (value instanceof Date) return value.toISOString();
  switch (type.kind) {
    case 'int32':
    case 'int64':
      if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
      if (typeof value === 'number') return value;
      return integerText(String(value));
    case 'float':
      if (typeof value === 'number') return value;
      if (typeof value === 'bigint') return Number(value);
      return numberText(String(value));
    case 'decimal':
      return String(value);
    case 'bool':
      return toBool(value);
    case 'guid':
      return String(value).toLowerCase();
    case 'datetime':
      // "2026-12-15 10:00:00" (SQLite's CURRENT_TIMESTAMP) → ISO 8601 with T.
      return String(value).replace(/^(\d{4}-\d\d-\d\d) (\d\d:)/, '$1T$2');
    case 'time':
      // SQL Server's time(7) always writes seven digits: "08:30:00.0000000".
      return String(value).replace(/^(-?\d+:\d\d:\d\d)(?:\.0+|(\.\d*[1-9])0+)$/, '$1$2');
    default:
      return typeof value === 'boolean' ? value : String(value);
  }
}

/**
 * A wire value back as a value for the database (keys of /snapshot pages): big int64 strings as
 * bigint, binary as bytes; everything else as it is.
 */
export function fromWire(type: LogicalType, value: WireValue): string | number | bigint | boolean | null | Uint8Array {
  if (value === null) return null;
  if (type.kind === 'int64' && typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
  if (type.kind === 'binary' && typeof value === 'string') return fromBase64(value);
  return value;
}

const integerText = (s: string): WireValue => (/^-?\d+$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : s);
const numberText = (s: string): WireValue => (s.trim() !== '' && Number.isFinite(Number(s)) ? Number(s) : s);

function toBool(value: unknown): WireValue {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return Number(value) !== 0;
  const s = String(value).trim().toLowerCase();
  if (['1', 'true', 't', 'yes', 'y'].includes(s)) return true;
  if (['0', 'false', 'f', 'no', 'n'].includes(s)) return false;
  return String(value);
}

function base64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const fromBase64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
