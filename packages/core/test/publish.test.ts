import { describe, expect, it } from 'vitest';
import type { DbColumn, DbSchema, ProfileTable } from '@sync-link/protocol';
import { buildPublishedSchema, toDeviceSchema } from '../src';

const col = (name: string, extra: Partial<DbColumn> = {}): DbColumn => ({
  name,
  nativeType: 'TEXT',
  type: { kind: 'text' },
  nullable: true,
  default: null,
  autoIncrement: false,
  generated: false,
  ...extra,
});

const DB: DbSchema = {
  tables: [
    {
      schema: null,
      name: 'Work Orders',
      columns: [
        col('id', { type: { kind: 'int64' }, nullable: false, autoIncrement: true }),
        col('customer_id', { type: { kind: 'int64' }, nullable: false }),
        col('status', { type: { kind: 'string', maxLength: 20 }, nullable: false, default: "'open'" }),
        col('notes'),
        col('created_by', { nullable: false }),
        col('price', { type: { kind: 'decimal', precision: 10, scale: 2 }, nullable: false }),
      ],
      primaryKey: ['id'],
      foreignKeys: [],
      uniqueKeys: [],
    },
  ],
};

const profileTable: ProfileTable = {
  schema: null,
  name: 'Work Orders',
  clientName: 'work_orders',
  direction: 'twoWay',
  conflictPolicy: 'lastWriteWins',
  filter: '  customer_id = {{user.customer_id}}  ',
  columns: [
    { name: 'id', clientName: 'wo_id', mode: 'inherit', conflictPolicy: null },
    { name: 'customer_id', clientName: 'customer_id', mode: 'inherit', conflictPolicy: null },
    { name: 'status', clientName: 'status', mode: 'readOnly', conflictPolicy: null },
    { name: 'notes', clientName: 'notes', mode: 'clientOwned', conflictPolicy: 'manual' },
    { name: 'price', clientName: 'price', mode: 'readOnly', conflictPolicy: null },
  ],
  insertDefaults: { created_by: '{{user.id}}', price: '0' },
};

describe('buildPublishedSchema: references', () => {
  const customers = {
    schema: null,
    name: 'customers',
    columns: [col('id', { type: { kind: 'int64' as const }, nullable: false, autoIncrement: true }), col('name')],
    primaryKey: ['id'],
    foreignKeys: [],
    uniqueKeys: [],
  };
  const orders = {
    ...DB.tables[0]!,
    foreignKeys: [
      { columns: ['customer_id'], refSchema: null, refTable: 'customers', refColumns: ['id'] },
      { columns: ['created_by'], refSchema: null, refTable: 'users', refColumns: ['id'] },
    ],
  };
  const db: DbSchema = { tables: [orders, customers] };
  const clients: ProfileTable = {
    ...profileTable,
    name: 'customers',
    clientName: 'clients',
    filter: '',
    insertDefaults: {},
    columns: [{ name: 'id', clientName: 'client_id', mode: 'inherit', conflictPolicy: null }],
  };

  it('keeps references between synchronized columns, in device names', () => {
    const [t] = buildPublishedSchema([profileTable, clients], db).tables;
    expect(t!.foreignKeys).toEqual([{ columns: ['customer_id'], refTable: 'clients', refColumns: ['client_id'] }]);
    expect(toDeviceSchema({ tables: [t!] }).tables[0]!.foreignKeys).toEqual(t!.foreignKeys);
  });

  it('has none when the table referred to is not synchronized', () => {
    const [t] = buildPublishedSchema([profileTable], db).tables;
    expect(t).not.toHaveProperty('foreignKeys');
    expect(toDeviceSchema({ tables: [t!] }).tables[0]).not.toHaveProperty('foreignKeys');
  });
});

describe('buildPublishedSchema', () => {
  const published = buildPublishedSchema([profileTable], DB);
  const t = published.tables[0]!;

  it('uses device names, keeps the source names', () => {
    expect(t).toMatchObject({ source: { schema: null, name: 'Work Orders' }, name: 'work_orders', primaryKey: ['wo_id'], serverAssignedKey: true });
    expect(t.columns.map((c) => [c.source, c.name])).toEqual([
      ['id', 'wo_id'],
      ['customer_id', 'customer_id'],
      ['status', 'status'],
      ['notes', 'notes'],
      ['price', 'price'],
    ]);
  });

  it('resolves directions, policies and what a device must fill in', () => {
    expect(t.columns.map((c) => ({ name: c.name, direction: c.direction, policy: c.conflictPolicy, required: c.required }))).toEqual([
      // The database assigns the key.
      { name: 'wo_id', direction: 'twoWay', policy: 'lastWriteWins', required: false },
      { name: 'customer_id', direction: 'twoWay', policy: 'lastWriteWins', required: true },
      { name: 'status', direction: 'serverToClient', policy: 'lastWriteWins', required: false },
      { name: 'notes', direction: 'clientToServer', policy: 'manual', required: false },
      // Required in the database, but read-only: the insert default fills it.
      { name: 'price', direction: 'serverToClient', policy: 'lastWriteWins', required: false },
    ]);
  });

  it('keeps the filter (trimmed) and insert defaults for the server', () => {
    expect(t.filter).toBe('customer_id = {{user.customer_id}}');
    expect(t.insertDefaults).toEqual({ created_by: '{{user.id}}', price: '0' });
  });

  it('gives devices only what they need', () => {
    expect(toDeviceSchema(published).tables[0]).toEqual({
      name: 'work_orders',
      direction: 'twoWay',
      primaryKey: ['wo_id'],
      serverAssignedKey: true,
      columns: [
        { name: 'wo_id', type: { kind: 'int64' }, nullable: false, required: false, direction: 'twoWay' },
        { name: 'customer_id', type: { kind: 'int64' }, nullable: false, required: true, direction: 'twoWay' },
        { name: 'status', type: { kind: 'string', maxLength: 20 }, nullable: false, required: false, direction: 'serverToClient' },
        { name: 'notes', type: { kind: 'text' }, nullable: true, required: false, direction: 'clientToServer' },
        { name: 'price', type: { kind: 'decimal', precision: 10, scale: 2 }, nullable: false, required: false, direction: 'serverToClient' },
      ],
    });
  });

  it('throws for what validation refuses', () => {
    expect(() => buildPublishedSchema([{ ...profileTable, name: 'gone' }], DB)).toThrow();
    expect(() => buildPublishedSchema([{ ...profileTable, columns: profileTable.columns.slice(1) }], DB)).toThrow();
  });
});
