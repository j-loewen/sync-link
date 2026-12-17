import { describe, expect, it } from 'vitest';
import type { LogicalType } from '@sync-link/protocol';
import { canonicalDecimal, checkWire, decideConflict, mergeColumn, sameWire } from '../src';

const t = (kind: string, extra: object = {}) => ({ kind, ...extra }) as LogicalType;

describe('3-way merge of a column', () => {
  const text = t('text');
  it.each([
    // base, server, device → result
    ['a', 'a', 'b', 'apply'], // only the device changed it
    ['a', 'b', 'b', 'same'], // both changed it the same way
    ['a', 'b', 'c', 'conflict'], // both changed it differently
    ['a', 'b', 'a', 'conflict'], // the device "changed" it back to the old value: still both
    [null, null, 'x', 'apply'],
    [null, 'y', 'x', 'conflict'],
    [undefined, 'y', 'y', 'same'], // no base (insert of an existing key): only equal is not a conflict
    [undefined, 'y', 'x', 'conflict'],
  ] as const)('base %j, server %j, device %j: %s', (base, server, device, result) => {
    expect(mergeColumn(text, base, server, device)).toBe(result);
  });

  it('compares values as their type', () => {
    expect(mergeColumn(t('decimal'), '24.90', '24.9', '30')).toBe('apply');
    expect(mergeColumn(t('guid'), 'ABC', 'abc', 'def')).toBe('apply');
    expect(mergeColumn(t('int64'), 5, '5', 6)).toBe('apply');
    expect(mergeColumn(t('datetime'), '2026-12-15 10:00:00', '2026-12-15T10:00:00', '2026-12-16T10:00:00')).toBe('apply');
    expect(mergeColumn(t('time'), '08:30', '08:30:00.000', '09:00:00')).toBe('apply');
    expect(sameWire(t('time'), '08:30:00.10', '08:30:00.1')).toBe(true);
    expect(sameWire(t('time'), '08:30:00', '08:30:01')).toBe(false);
    expect(sameWire(t('int32'), 1, '1.0')).toBe(false);
    expect(sameWire(t('float'), 1.5, '1.5')).toBe(true);
    expect(sameWire(t('bool'), true, 'true')).toBe(false);
    expect(sameWire(t('text'), null, '')).toBe(false);
  });
});

describe('conflict policies', () => {
  it('decides by policy', () => {
    expect(decideConflict('serverWins', '2026-12-15T10:00:00Z', null)).toBe('server');
    expect(decideConflict('clientWins', '2000-01-01T00:00:00Z', '2026-12-15T10:00:00Z')).toBe('device');
    expect(decideConflict('manual', '2026-12-15T10:00:00Z', null)).toBe('manual');
  });
  it('last change wins: the later one, the server on a tie, the device when the server change is unknown', () => {
    expect(decideConflict('lastWriteWins', '2026-12-15T10:00:01Z', '2026-12-15T10:00:00.000Z')).toBe('device');
    expect(decideConflict('lastWriteWins', '2026-12-15T09:59:59Z', '2026-12-15T10:00:00.000Z')).toBe('server');
    expect(decideConflict('lastWriteWins', '2026-12-15T10:00:00Z', '2026-12-15T10:00:00.000Z')).toBe('server');
    expect(decideConflict('lastWriteWins', '2026-12-15T11:00:00+01:00', '2026-12-15T10:00:00.500Z')).toBe('server');
    expect(decideConflict('lastWriteWins', '2026-12-15T10:00:00Z', null)).toBe('device');
  });
});

describe('values from devices', () => {
  it('normalizes decimals', () => {
    expect(['0024.500', '-0.0', '.5', '5.', '+3', '1e3', 'x', '', '.'].map(canonicalDecimal)).toEqual(['24.5', '0', '0.5', '5', '3', '1000', null, null, null]);
  });

  it.each([
    [t('string', { maxLength: 3 }), 'abc', null],
    [t('string', { maxLength: 3 }), 'abcd', 'longer than 3 characters'],
    [t('string', { maxLength: 2 }), '😀😀', null],
    [t('text'), 5, 'expected a string, got 5'],
    [t('int32'), 2 ** 31, 'expected a 32-bit integer, got 2147483648'],
    [t('int32'), 1.5, 'expected a 32-bit integer, got 1.5'],
    [t('int64'), '9223372036854775807', null],
    [t('int64'), '9223372036854775808', 'expected a 64-bit integer, got "9223372036854775808"'],
    [t('int64'), 2 ** 60, 'expected an integer (a string of digits beyond ±2^53), got 1152921504606847000'],
    [t('float'), 1.25, null],
    [t('decimal', { precision: 5, scale: 2 }), '123.45', null],
    [t('decimal', { precision: 5, scale: 2 }), '123.456', 'more than 2 decimal places'],
    [t('decimal', { precision: 5, scale: 2 }), 1234.5, 'too large for decimal(5,2)'],
    [t('decimal', { precision: 5, scale: 2 }), '0.5', null],
    [t('decimal'), 'abc', 'expected a decimal number, got "abc"'],
    [t('bool'), 1, 'expected true or false, got 1'],
    [t('guid'), '6F1C2A7E-3B0D-4C47-9A51-0D6F7B2E9C11', null],
    [t('guid'), 'nope', 'expected a guid, got "nope"'],
    [t('date'), '2026-02-29', 'expected a valid date, got "2026-02-29"'],
    [t('date'), '2028-02-29', null],
    [t('datetime'), '2026-12-15T10:00:00.123+01:00', null],
    [t('datetime'), '2026-12-15 10:00:00', null],
    [t('datetime'), 'tomorrow', 'expected a date and time (ISO 8601), got "tomorrow"'],
    [t('time'), '08:30:00.5', null],
    [t('time'), '24:00:00', 'expected a time of day (HH:MM:SS), got "24:00:00"'],
    [t('binary'), 'AAEC', null],
    [t('binary'), 'AAE', 'expected base64, got "AAE"'],
    [t('int32'), null, null],
  ] as const)('%j %j', (type, value, error) => {
    expect(checkWire(type, value)).toBe(error);
  });
});
