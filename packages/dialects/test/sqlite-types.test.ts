import { describe, expect, it } from 'vitest';
import { sqliteLogicalType } from '../src';

describe('sqliteLogicalType', () => {
  it.each([
    ['INTEGER', { kind: 'int64' }],
    ['bigint', { kind: 'int64' }],
    ['INT', { kind: 'int32' }],
    ['smallint', { kind: 'int32' }],
    ['VARCHAR(50)', { kind: 'string', maxLength: 50 }],
    ['NVARCHAR( 100 )', { kind: 'string', maxLength: 100 }],
    ['CHARACTER(20)', { kind: 'string', maxLength: 20 }],
    ['VARCHAR', { kind: 'text' }],
    ['TEXT', { kind: 'text' }],
    ['CLOB', { kind: 'text' }],
    ['DECIMAL(10,2)', { kind: 'decimal', precision: 10, scale: 2 }],
    ['NUMERIC(8)', { kind: 'decimal', precision: 8 }],
    ['NUMERIC', { kind: 'decimal' }],
    ['MONEY', { kind: 'decimal', precision: 19, scale: 4 }],
    ['REAL', { kind: 'float' }],
    ['DOUBLE PRECISION', { kind: 'float' }],
    ['BOOLEAN', { kind: 'bool' }],
    ['DATE', { kind: 'date' }],
    ['DATETIME', { kind: 'datetime' }],
    ['TIME', { kind: 'time' }],
    ['TIMESTAMP', { kind: 'datetime' }],
    ['UUID', { kind: 'guid' }],
    ['UNIQUEIDENTIFIER', { kind: 'guid' }],
    ['BLOB', { kind: 'binary' }],
    // SQLite's affinity rules for names it doesn't know.
    ['UNSIGNED INTEGER', { kind: 'int64' }],
    ['LONGBLOB', { kind: 'binary' }],
    ['FLOAT8', { kind: 'float' }],
    ['JSON', { kind: 'text' }],
    ['SOMETHING', { kind: 'decimal' }],
  ])('%s', (declared, expected) => {
    expect(sqliteLogicalType(declared)).toEqual(expected);
  });

  it('has no type for an undeclared column', () => {
    expect(sqliteLogicalType('')).toBeNull();
  });
});
