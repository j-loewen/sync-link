import type { ConflictPolicy, LogicalType, WireValue } from '@sync-link/protocol';

/**
 * Merging a device's change into the server's row, one column at a time (3-way: the value the
 * device started from, the server's value now, the device's new value).
 */

/** What to do with one changed column. */
export type ColumnMerge =
  /** The server has the device's value already. */
  | 'same'
  /** Only the device changed it: take the device's value. */
  | 'apply'
  /** Both changed it, to different values: the policy decides. */
  | 'conflict';

/**
 * `base` undefined: the device did not say what it started from (e.g. an insert of a key the
 * server has): any difference is a conflict.
 */
export function mergeColumn(type: LogicalType, base: WireValue | undefined, server: WireValue, device: WireValue): ColumnMerge {
  if (sameWire(type, server, device)) return 'same';
  if (base !== undefined && sameWire(type, base, server)) return 'apply';
  return 'conflict';
}

/**
 * Who wins a conflict. Times are ISO 8601; `serverTime` is the row's last recorded change (null:
 * none recorded since tracking was installed, so the server's value is older than the device's
 * change), `deviceTime` the device's change corrected to the server's clock.
 */
export function decideConflict(policy: ConflictPolicy, deviceTime: string, serverTime: string | null): 'server' | 'device' | 'manual' {
  switch (policy) {
    case 'serverWins':
      return 'server';
    case 'clientWins':
      return 'device';
    case 'manual':
      return 'manual';
    case 'lastWriteWins':
      return serverTime === null || Date.parse(deviceTime) > Date.parse(serverTime) ? 'device' : 'server';
  }
}

/** Whether two wire values are the same value of a type ("24.90" and "24.9", "ABC" and "abc" as guids, ...). */
export function sameWire(type: LogicalType, a: WireValue, b: WireValue): boolean {
  return canonical(type, a) === canonical(type, b);
}

function canonical(type: LogicalType, v: WireValue): string | boolean | null {
  if (v === null) return null;
  switch (type.kind) {
    case 'int32':
    case 'int64':
      if (typeof v === 'number' && Number.isInteger(v)) return `n:${BigInt(v)}`;
      if (typeof v === 'string' && /^[+-]?\d+$/.test(v.trim())) return `n:${BigInt(v.trim())}`;
      return `x:${String(v)}`;
    case 'float':
      if (typeof v === 'number') return `n:${v}`;
      return typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? `n:${Number(v)}` : `x:${v}`;
    case 'decimal': {
      const d = canonicalDecimal(String(v));
      return d === null ? `x:${String(v)}` : `n:${d}`;
    }
    case 'bool':
      return typeof v === 'boolean' ? v : `x:${String(v)}`;
    case 'guid':
      return `s:${String(v).toLowerCase()}`;
    case 'datetime':
      return `s:${String(v).replace(/^(\d{4}-\d\d-\d\d) /, '$1T')}`;
    case 'time': {
      // "08:30" is "08:30:00.000".
      const m = TIME.exec(String(v));
      return m ? `s:${m[1]}:${m[2] ?? '00'}.${(m[3] ?? '').replace(/0+$/, '')}` : `s:${String(v)}`;
    }
    default:
      return `s:${String(v)}`;
  }
}

const DECIMAL = /^([+-]?)(\d*)(?:\.(\d*))?$/;

/** "0024.500" → "24.5", "-0.0" → "0"; null when it is not a plain decimal number. */
export function canonicalDecimal(text: string): string | null {
  const t = text.trim();
  if (/e/i.test(t)) {
    const n = Number(t);
    return Number.isFinite(n) ? canonicalDecimal(n.toFixed(20)) : null;
  }
  const m = DECIMAL.exec(t);
  if (!m || (m[2] === '' && (m[3] ?? '') === '')) return null;
  const int = m[2]!.replace(/^0+(?=\d)/, '') || '0';
  const frac = (m[3] ?? '').replace(/0+$/, '');
  const abs = frac ? `${int}.${frac}` : int;
  return m[1] === '-' && abs !== '0' ? `-${abs}` : abs;
}

const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE = /^(\d{4})-(\d\d)-(\d\d)$/;
const DATETIME = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d{1,9})?)?(Z|[+-]\d\d:?\d\d)?$/;
const TIME = /^((?:[01]\d|2[0-3]):[0-5]\d)(?::([0-5]\d)(?:\.(\d{1,9}))?)?$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/** Why a value from a device does not fit its column's type; null when it fits (or is null). */
export function checkWire(type: LogicalType, value: WireValue): string | null {
  if (value === null) return null;
  const expected = (what: string) => `expected ${what}, got ${JSON.stringify(value)}`;
  switch (type.kind) {
    case 'string':
      if (typeof value !== 'string') return expected('a string');
      return [...value].length > type.maxLength ? `longer than ${type.maxLength} characters` : null;
    case 'text':
      return typeof value === 'string' ? null : expected('a string');
    case 'int32':
      return typeof value === 'number' && Number.isInteger(value) && value >= -(2 ** 31) && value < 2 ** 31 ? null : expected('a 32-bit integer');
    case 'int64': {
      if (typeof value === 'number') return Number.isSafeInteger(value) ? null : expected('an integer (a string of digits beyond ±2^53)');
      if (typeof value !== 'string' || !/^-?\d+$/.test(value)) return expected('a 64-bit integer');
      const n = BigInt(value);
      return n >= INT64_MIN && n <= INT64_MAX ? null : expected('a 64-bit integer');
    }
    case 'float':
      return typeof value === 'number' && Number.isFinite(value) ? null : expected('a number');
    case 'decimal': {
      const d = typeof value === 'number' ? (Number.isFinite(value) ? canonicalDecimal(String(value)) : null) : typeof value === 'string' ? canonicalDecimal(value) : null;
      if (d === null) return expected('a decimal number');
      const [int = '', frac = ''] = d.replace('-', '').split('.');
      if (type.scale !== undefined && frac.length > type.scale) return `more than ${type.scale} decimal places`;
      if (type.precision !== undefined && (int === '0' ? 0 : int.length) > type.precision - (type.scale ?? 0)) return `too large for decimal(${type.precision},${type.scale ?? 0})`;
      return null;
    }
    case 'bool':
      return typeof value === 'boolean' ? null : expected('true or false');
    case 'guid':
      return typeof value === 'string' && GUID.test(value) ? null : expected('a guid');
    case 'date': {
      const m = typeof value === 'string' ? DATE.exec(value) : null;
      if (!m) return expected('a date (YYYY-MM-DD)');
      const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
      return d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) ? null : expected('a valid date');
    }
    case 'datetime':
      return typeof value === 'string' && DATETIME.test(value) && !Number.isNaN(Date.parse(value.replace(' ', 'T'))) ? null : expected('a date and time (ISO 8601)');
    case 'time':
      return typeof value === 'string' && TIME.test(value) ? null : expected('a time of day (HH:MM:SS)');
    case 'binary':
      return typeof value === 'string' && BASE64.test(value) ? null : expected('base64');
  }
}
