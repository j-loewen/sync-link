import { describe, expect, it } from 'vitest';
import type { LogicalType } from '@sync-link/protocol';
import { fromWire, toWire } from '../src';

const T = (kind: string, extra = {}) => ({ kind, ...extra }) as LogicalType;

describe('wire values', () => {
  it('encode numbers exactly', () => {
    expect(toWire(T('int64'), 5n)).toBe(5);
    expect(toWire(T('int64'), 9007199254740993n)).toBe('9007199254740993');
    expect(toWire(T('int32'), '42')).toBe(42);
    expect(toWire(T('int32'), 'abc')).toBe('abc');
    expect(toWire(T('decimal'), 24.9)).toBe('24.9');
    expect(toWire(T('decimal'), 85n)).toBe('85');
    expect(toWire(T('float'), 1.5)).toBe(1.5);
    expect(toWire(T('float'), 2n)).toBe(2);
  });

  it('encode the other types', () => {
    expect(toWire(T('bool'), 1n)).toBe(true);
    expect(toWire(T('bool'), 0)).toBe(false);
    expect(toWire(T('bool'), 'false')).toBe(false);
    expect(toWire(T('guid'), 'A4E8D3B2-91F5-4E1A-B7C6-55D0E2F8A913')).toBe('a4e8d3b2-91f5-4e1a-b7c6-55d0e2f8a913');
    expect(toWire(T('datetime'), '2026-12-15 10:00:00')).toBe('2026-12-15T10:00:00');
    expect(toWire(T('date'), '2026-12-15')).toBe('2026-12-15');
    expect(toWire(T('time'), '08:30:00.0000000')).toBe('08:30:00');
    expect(toWire(T('time'), '08:30:00.1200000')).toBe('08:30:00.12');
    expect(toWire(T('time'), '23:59:59.1234567')).toBe('23:59:59.1234567');
    expect(toWire(T('time'), '08:30')).toBe('08:30');
    // A duration in MySQL.
    expect(toWire(T('time'), '-100:00:00.000')).toBe('-100:00:00');
    expect(toWire(T('binary'), new Uint8Array([1, 2, 255]))).toBe('AQL/');
    expect(toWire(T('text'), null)).toBeNull();
    expect(toWire(T('string', { maxLength: 5 }), 12)).toBe('12');
  });

  it('decode keys for the database', () => {
    expect(fromWire(T('int64'), '9007199254740993')).toBe(9007199254740993n);
    expect(fromWire(T('int64'), 5)).toBe(5);
    expect(fromWire(T('binary'), 'AQL/')).toEqual(new Uint8Array([1, 2, 255]));
    expect(fromWire(T('text'), 'x')).toBe('x');
  });
});
