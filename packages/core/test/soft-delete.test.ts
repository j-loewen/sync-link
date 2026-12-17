import { describe, expect, it } from 'vitest';
import type { DbColumn, DbTable, SoftDeleteSetting, TableSoftDelete } from '@sync-link/protocol';
import { resolveSoftDelete } from '../src';

const col = (name: string, extra: Partial<DbColumn> = {}): DbColumn => ({
  name,
  nativeType: '',
  type: { kind: 'text' },
  nullable: false,
  default: null,
  autoIncrement: false,
  generated: false,
  ...extra,
});
const orders: DbTable = {
  schema: null,
  name: 'orders',
  columns: [
    col('id', { type: { kind: 'int64' } }),
    col('DelFlag', { type: { kind: 'bool' }, default: "('0')" }),
    col('state', { type: { kind: 'string', maxLength: 3 }, default: "N'ok'" }),
    col('gone', { type: { kind: 'int32' }, nullable: true }),
    col('ended', { type: { kind: 'datetime' }, nullable: true }),
    col('total', { type: { kind: 'int32' }, generated: true }),
  ],
  primaryKey: ['id'],
  foreignKeys: [],
  uniqueKeys: [],
};
const ON: SoftDeleteSetting = { enabled: true, column: 'delflag', value: '1' };
const OFF: SoftDeleteSetting = { ...ON, enabled: false };
const resolve = (own: Partial<TableSoftDelete> | null, setting: SoftDeleteSetting | null = ON, table = orders) =>
  resolveSoftDelete(own ? { softDelete: { mode: 'default', column: null, value: null, ...own } } : {}, table, setting);
const NONE = { softDelete: null, problem: null };

describe('resolveSoftDelete', () => {
  it('follows the database setting where the table has the column, in any case', () => {
    const marked = { softDelete: { column: 'DelFlag', type: { kind: 'bool' }, value: true, live: false }, problem: null };
    expect(resolve(null)).toEqual(marked);
    expect(resolve({ mode: 'default' })).toEqual(marked);
    expect(resolve(null, OFF)).toEqual(NONE);
    expect(resolve(null, null)).toEqual(NONE);
    expect(resolve(null, { ...ON, column: 'deleted' })).toEqual(NONE);
  });

  it('can be off for a table, or have its own column and value, also when the database has none', () => {
    expect(resolve({ mode: 'off' })).toEqual(NONE);
    expect(resolve({ mode: 'on' }, OFF).softDelete).toMatchObject({ column: 'DelFlag', value: true });
    expect(resolve({ mode: 'on', column: 'gone' }).softDelete).toEqual({ column: 'gone', type: { kind: 'int32' }, value: 1, live: null });
    expect(resolve({ mode: 'on', column: 'state', value: 'del' }, null).softDelete).toMatchObject({ column: 'state', value: 'del', live: 'ok' });
    expect(resolve({ mode: 'on', value: '0' }).softDelete).toMatchObject({ value: false, live: true });
  });

  it('refuses columns that cannot mark a row, and values that do not fit', () => {
    for (const column of ['missing', 'id', 'ended', 'total']) expect(resolve({ mode: 'on', column }), column).toEqual({ softDelete: null, problem: { code: 'soft_delete_column', column, value: '1' } });
    expect(resolve({ mode: 'on' }, null).problem).toEqual({ code: 'soft_delete_column', column: '', value: '' });
    for (const [column, value] of [['DelFlag', 'yes'], ['gone', '1.5'], ['state', 'deleted']] as const)
      expect(resolve({ mode: 'on', column, value }).problem, value).toEqual({ code: 'soft_delete_value', column, value });
  });

  it('knows the value of rows that are not deleted from the default, or not at all', () => {
    const live = (patch: Partial<DbColumn>, value: string) =>
      resolve({ mode: 'on', column: 'c', value }, null, { ...orders, columns: [...orders.columns, col('c', patch)] }).softDelete?.live;
    expect(live({ default: "'N'::bpchar" }, 'Y')).toBe('N');
    expect(live({ default: 'N' }, 'Y')).toBe('N');
    expect(live({ default: 'get_state()' }, 'Y')).toBeUndefined();
    expect(live({ default: "'Y'" }, 'Y')).toBeUndefined();
    expect(live({ type: { kind: 'int32' }, default: '((5))' }, '1')).toBe(5);
    expect(live({ type: { kind: 'int32' } }, '1')).toBe(0);
    expect(live({ type: { kind: 'int32' } }, '0')).toBeUndefined();
  });
});
