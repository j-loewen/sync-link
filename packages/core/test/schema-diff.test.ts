import { describe, expect, it } from 'vitest';
import type { DeviceSchema, LogicalType, PublishedColumn, PublishedSchema, PublishedTable, SchemaOp } from '@sync-link/protocol';
import { applySchemaOps, diffSchemas, toDeviceSchema } from '../src';

const col = (source: string, patch: Partial<PublishedColumn> = {}): PublishedColumn => ({
  name: source,
  source,
  type: { kind: 'text' },
  nullable: true,
  required: false,
  direction: 'twoWay',
  conflictPolicy: 'serverWins',
  ...patch,
});
const table = (source: string, columns: PublishedColumn[], patch: Partial<PublishedTable> = {}): PublishedTable => ({
  source: { schema: null, name: source },
  name: source,
  direction: 'twoWay',
  primaryKey: [columns[0]!.name],
  serverAssignedKey: false,
  columns,
  filter: '',
  insertDefaults: {},
  ...patch,
});

const id = col('id', { type: { kind: 'guid' }, nullable: false });
const customers = table('customers', [id, col('name'), col('email')]);
const orders = table('orders', [id, col('customer_id', { type: { kind: 'int64' } }), col('notes')]);
const V1: PublishedSchema = { tables: [customers, orders] };

/** The schema with one table replaced (by device name). */
const withTable = (s: PublishedSchema, name: string, t: PublishedTable | null): PublishedSchema => ({
  tables: s.tables.flatMap((x) => (x.name === name ? (t ? [t] : []) : [x])),
});
const withColumns = (t: PublishedTable, map: (c: PublishedColumn) => PublishedColumn | null) => ({
  ...t,
  columns: t.columns.flatMap((c) => {
    const n = map(c);
    return n ? [n] : [];
  }),
});

/** Columns and tables in name order: the order on a device does not matter. */
const normalize = (s: DeviceSchema) =>
  [...s.tables].sort((a, b) => a.name.localeCompare(b.name)).map((t) => ({ ...t, columns: [...t.columns].sort((a, b) => a.name.localeCompare(b.name)) }));

/** The diff, checked to turn the old device schema into the new one. */
function diff(from: PublishedSchema | null, to: PublishedSchema) {
  const result = diffSchemas(from, to);
  const applied = applySchemaOps(from ? toDeviceSchema(from) : { tables: [] }, result.ops);
  expect(normalize(applied)).toEqual(normalize(toDeviceSchema(to)));
  return result;
}

describe('diffSchemas', () => {
  it('creates everything for a new device', () => {
    expect(diff(null, V1)).toEqual({
      ops: [
        { op: 'createTable', table: toDeviceSchema(V1).tables[0] },
        { op: 'createTable', table: toDeviceSchema(V1).tables[1] },
      ],
      resnapshot: ['customers', 'orders'],
    });
  });

  it('finds nothing between equal versions', () => {
    expect(diff(V1, structuredClone(V1))).toEqual({ ops: [], resnapshot: [] });
  });

  it('loads a table again when other rows count as deleted', () => {
    const softDelete = { column: 'delflag', type: { kind: 'bool' as const }, value: true, live: false };
    const on = withTable(V1, 'customers', { ...customers, softDelete });
    expect(diff(V1, on)).toEqual({ ops: [], resnapshot: ['customers'] });
    expect(diff(on, V1).resnapshot).toEqual(['customers']);
    expect(diff(on, withTable(V1, 'customers', { ...customers, softDelete: { ...softDelete, value: false } })).resnapshot).toEqual(['customers']);
    expect(diff(on, structuredClone(on)).resnapshot).toEqual([]);
    expect(JSON.stringify(toDeviceSchema(on))).not.toContain('delflag');
  });

  it('adds a column and loads the table again', () => {
    const to = withTable(V1, 'customers', { ...customers, columns: [...customers.columns, col('phone')] });
    expect(diff(V1, to)).toEqual({ ops: [{ op: 'addColumn', table: 'customers', column: { name: 'phone', type: { kind: 'text' }, nullable: true, required: false, direction: 'twoWay' } }], resnapshot: ['customers'] });
  });

  it('drops a column without loading again', () => {
    const to = withTable(V1, 'customers', withColumns(customers, (c) => (c.source === 'email' ? null : c)));
    expect(diff(V1, to)).toEqual({ ops: [{ op: 'dropColumn', table: 'customers', column: 'email' }], resnapshot: [] });
  });

  it('renames when only the device name changes: the data stays', () => {
    const to = withTable(V1, 'customers', withColumns({ ...customers, name: 'clients' }, (c) => (c.source === 'name' ? { ...c, name: 'full_name' } : c)));
    expect(diff(V1, to)).toEqual({
      ops: [
        { op: 'renameTable', table: 'customers', to: 'clients' },
        { op: 'renameColumn', table: 'clients', column: 'name', to: 'full_name' },
      ],
      resnapshot: [],
    });
  });

  it('swaps names through temporary ones', () => {
    const to = withTable(V1, 'customers', withColumns(customers, (c) => (c.source === 'name' ? { ...c, name: 'email' } : c.source === 'email' ? { ...c, name: 'name' } : c)));
    expect(diff(V1, to).ops).toEqual([
      { op: 'renameColumn', table: 'customers', column: 'name', to: '_sl_tmp_0' },
      { op: 'renameColumn', table: 'customers', column: 'email', to: '_sl_tmp_1' },
      { op: 'renameColumn', table: 'customers', column: '_sl_tmp_0', to: 'email' },
      { op: 'renameColumn', table: 'customers', column: '_sl_tmp_1', to: 'name' },
    ]);
  });

  it('changes the case of a name through a temporary one', () => {
    expect(diff(V1, withTable(V1, 'orders', { ...orders, name: 'Orders' })).ops).toEqual([
      { op: 'renameTable', table: 'orders', to: '_sl_tmp_0' },
      { op: 'renameTable', table: '_sl_tmp_0', to: 'Orders' },
    ]);
  });

  it('alters columns; only a new type loads the table again', () => {
    const nullable = withTable(V1, 'orders', withColumns(orders, (c) => (c.source === 'notes' ? { ...c, nullable: false, required: true } : c)));
    expect(diff(V1, nullable)).toEqual({
      ops: [{ op: 'alterColumn', table: 'orders', column: { name: 'notes', type: { kind: 'text' }, nullable: false, required: true, direction: 'twoWay' } }],
      resnapshot: [],
    });
    const typed = withTable(V1, 'orders', withColumns(orders, (c) => (c.source === 'notes' ? { ...c, type: { kind: 'string', maxLength: 50 } } : c)));
    expect(diff(V1, typed).resnapshot).toEqual(['orders']);
  });

  it('loads a table again when its filter changes', () => {
    expect(diff(V1, withTable(V1, 'orders', { ...orders, filter: 'customer_id = {{user.customer}}' }))).toEqual({ ops: [], resnapshot: ['orders'] });
  });

  it('ignores what devices do not see', () => {
    const to = withTable(V1, 'orders', withColumns({ ...orders, insertDefaults: { x: '1' } }, (c) => ({ ...c, conflictPolicy: 'manual' })));
    expect(diff(V1, to)).toEqual({ ops: [], resnapshot: [] });
  });

  it('changes a direction with its columns', () => {
    const to = withTable(V1, 'customers', withColumns({ ...customers, direction: 'serverToClient' }, (c) => ({ ...c, direction: 'serverToClient' })));
    const { ops, resnapshot } = diff(V1, to);
    expect(ops.map((o) => o.op)).toEqual(['alterColumn', 'alterColumn', 'alterColumn', 'alterTable']);
    expect(ops.at(-1)).toEqual({ op: 'alterTable', table: 'customers', direction: 'serverToClient', serverAssignedKey: false, foreignKeys: [] });
    expect(resnapshot).toEqual(['customers']);
  });

  it('sends references, and changes them when a name they use changes', () => {
    const ref = { columns: ['customer_id'], refTable: 'customers', refColumns: ['id'] };
    const withRef = withTable(V1, 'orders', { ...orders, foreignKeys: [ref] });
    expect(diff(V1, withRef)).toEqual({ ops: [{ op: 'alterTable', table: 'orders', direction: 'twoWay', serverAssignedKey: false, foreignKeys: [ref] }], resnapshot: [] });
    expect(diff(null, withRef).ops[1]).toMatchObject({ op: 'createTable', table: { name: 'orders', foreignKeys: [ref] } });
    expect(diff(withRef, withRef)).toEqual({ ops: [], resnapshot: [] });

    const renamed: PublishedSchema = { tables: [{ ...customers, name: 'clients' }, { ...orders, foreignKeys: [{ ...ref, refTable: 'clients' }] }] };
    expect(diff(withRef, renamed).ops).toEqual([
      { op: 'renameTable', table: 'customers', to: 'clients' },
      { op: 'alterTable', table: 'orders', direction: 'twoWay', serverAssignedKey: false, foreignKeys: [{ ...ref, refTable: 'clients' }] },
    ]);
    // Taken away again: an empty list, so the device forgets them.
    const after = applySchemaOps(toDeviceSchema(withRef), diff(withRef, V1).ops);
    expect(after.tables.find((t) => t.name === 'orders')).not.toHaveProperty('foreignKeys');
  });

  it('creates a table again when its primary key changes', () => {
    const to = withTable(V1, 'orders', { ...orders, primaryKey: ['customer_id', 'id'] });
    expect(diff(V1, to).ops.map((o) => o.op)).toEqual(['dropTable', 'createTable']);
  });

  it('drops before it creates, so a new table can take an old name', () => {
    const replacement = table('orders_v2', [id], { name: 'orders' });
    expect(diff(V1, withTable(V1, 'orders', replacement))).toMatchObject({
      ops: [{ op: 'dropTable', table: 'orders' }, { op: 'createTable', table: { name: 'orders' } }],
      resnapshot: ['orders'],
    });
  });

  it('always gives ops that turn one version into the other (random versions)', () => {
    let seed = 42;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;
    const types: LogicalType[] = [{ kind: 'text' }, { kind: 'int64' }, { kind: 'string', maxLength: 20 }];
    const names = ['a', 'b', 'c', 'A', 'B', 'x'];
    /** Unique names, case ignored. */
    const uniqueNames = (n: number) => {
      const out: string[] = [];
      while (out.length < n) {
        const name = pick(names) + (random() < 0.3 ? '1' : '');
        if (!out.some((o) => o.toLowerCase() === name.toLowerCase())) out.push(name);
      }
      return out;
    };
    const randomSchema = (): PublishedSchema => {
      const sources = ['s1', 's2', 's3', 's4'].filter(() => random() < 0.7);
      const tableNames = uniqueNames(sources.length);
      return {
        tables: sources.map((source, i) => {
          const columnSources = ['k', 'k2', 'c1', 'c2', 'c3'].filter((c) => c === 'k' || random() < 0.6);
          const columnNames = uniqueNames(columnSources.length);
          const columns = columnSources.map((s, j) => col(s, { name: columnNames[j]!, type: pick(types), nullable: random() < 0.5, direction: pick(['twoWay', 'serverToClient'] as const) }));
          const key = columns.filter((c) => c.source === 'k' || (c.source === 'k2' && random() < 0.3)).map((c) => c.name);
          return table(source, columns, { name: tableNames[i]!, primaryKey: key, direction: pick(['twoWay', 'serverToClient'] as const), serverAssignedKey: random() < 0.2 });
        }),
      };
    };
    for (let i = 0; i < 1000; i++) {
      const from = randomSchema();
      const to = randomSchema();
      diff(random() < 0.1 ? null : from, to);
    }
  });
});

describe('applySchemaOps', () => {
  const device = toDeviceSchema(V1);
  const fails = (ops: SchemaOp[]) => expect(() => applySchemaOps(device, ops)).toThrow();

  it('refuses operations that do not fit', () => {
    fails([{ op: 'dropTable', table: 'nope' }]);
    fails([{ op: 'renameTable', table: 'orders', to: 'CUSTOMERS' }]);
    fails([{ op: 'addColumn', table: 'orders', column: { name: 'Notes', type: { kind: 'text' }, nullable: true, required: false, direction: 'twoWay' } }]);
    fails([{ op: 'dropColumn', table: 'orders', column: 'id' }]);
    fails([{ op: 'createTable', table: device.tables[0]! }]);
    fails([{ op: 'teleport' } as unknown as SchemaOp]);
  });

  it('does not change the schema it was given', () => {
    const before = structuredClone(device);
    applySchemaOps(device, [{ op: 'renameColumn', table: 'orders', column: 'id', to: 'order_id' }]);
    expect(device).toEqual(before);
  });

  it('keeps the primary key when a key column is renamed', () => {
    const after = applySchemaOps(device, [{ op: 'renameColumn', table: 'orders', column: 'id', to: 'order_id' }]);
    expect(after.tables[1]!.primaryKey).toEqual(['order_id']);
  });
});
