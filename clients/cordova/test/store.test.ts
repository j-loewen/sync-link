import { describe, expect, it } from 'vitest';
import { applySchemaOps } from '@sync-link/core';
import type { DeviceSchema, SchemaOp, SchemaTable } from '@sync-link/protocol';
import type { CordovaSqliteStore } from '../src';
import { fakeCordovaStore } from './fake-plugin';

const ITEMS: SchemaTable = {
  name: 'items',
  direction: 'twoWay',
  primaryKey: ['id'],
  serverAssignedKey: false,
  columns: [
    { name: 'id', type: { kind: 'int64' }, nullable: false, required: false, direction: 'twoWay' },
    { name: 'label', type: { kind: 'string', maxLength: 20 }, nullable: true, required: false, direction: 'twoWay' },
    { name: 'active', type: { kind: 'bool' }, nullable: true, required: false, direction: 'twoWay' },
    { name: 'price', type: { kind: 'decimal', precision: 10, scale: 2 }, nullable: true, required: false, direction: 'twoWay' },
    { name: 'weight', type: { kind: 'float' }, nullable: true, required: false, direction: 'twoWay' },
    { name: 'picture', type: { kind: 'binary' }, nullable: true, required: false, direction: 'twoWay' },
    { name: 'seen', type: { kind: 'datetime' }, nullable: true, required: false, direction: 'twoWay' },
  ],
};

/** Applies ops one by one, like the client does. */
async function migrate(store: CordovaSqliteStore, schema: DeviceSchema, ops: SchemaOp[]): Promise<DeviceSchema> {
  return store.transaction(async (tx) => {
    let s = schema;
    for (const op of ops) {
      const after = applySchemaOps(s, [op]);
      await tx.applyOp(op, s, after);
      s = after;
    }
    return s;
  });
}

describe('CordovaSqliteStore', () => {
  it('keeps every logical type exactly, big integers too, through the plugin', async () => {
    const { store, db } = await fakeCordovaStore();
    await migrate(store, { tables: [] }, [{ op: 'createTable', table: ITEMS }]);
    const big = { id: '9007199254740993', label: 'Big', active: true, price: '24.90', weight: 1.5, picture: 'AAEC/w==', seen: '2026-12-15T10:00:00Z' };
    const small = { id: 2, label: null, active: false, price: null, weight: null, picture: null, seen: null };
    await store.transaction(async (tx) => {
      await tx.putRow(ITEMS, big);
      await tx.putRow(ITEMS, small);
    });
    expect(await store.transaction((tx) => tx.rows(ITEMS))).toEqual([small, big]);
    expect(await store.transaction((tx) => tx.getRow(ITEMS, { id: '9007199254740993' }))).toEqual(big);
    expect(await store.transaction((tx) => tx.keys(ITEMS))).toEqual(expect.arrayContaining([{ id: 2 }, { id: '9007199254740993' }]));
    // As the app sees them with SQL: integers as integers, binary as base64 text.
    expect(db.prepare('SELECT active, typeof(id) AS t, picture FROM items ORDER BY id').all()).toEqual([
      { active: 0, t: 'integer', picture: null },
      { active: 1, t: 'integer', picture: 'AAEC/w==' },
    ]);
    expect(await store.query('SELECT label FROM items WHERE active = ?', [true])).toEqual([{ label: 'Big' }]);
    // Only the columns sent change.
    await store.transaction((tx) => tx.putRow(ITEMS, { id: 2, label: 'Two' }));
    expect(await store.transaction((tx) => tx.getRow(ITEMS, { id: 2 }))).toEqual({ ...small, label: 'Two' });
  });

  it('rolls a transaction back when it throws, or when a statement fails', async () => {
    const { store } = await fakeCordovaStore();
    await migrate(store, { tables: [] }, [{ op: 'createTable', table: ITEMS }]);
    await expect(
      store.transaction(async (tx) => {
        await tx.putRow(ITEMS, { id: 1 });
        await tx.setMeta('cursor', 5);
        throw new Error('stop');
      }),
    ).rejects.toThrow('stop');
    await expect(
      store.transaction(async (tx) => {
        await tx.putRow(ITEMS, { id: 1 });
        await tx.putRow({ ...ITEMS, name: 'missing' }, { id: 1 });
      }),
    ).rejects.toThrow(/no such table: missing/);
    expect(await store.transaction((tx) => tx.rows(ITEMS))).toEqual([]);
    expect(await store.transaction((tx) => tx.getMeta('cursor'))).toBeNull();
    // The next transaction works: none is left open.
    await store.transaction((tx) => tx.putRow(ITEMS, { id: 3 }));
    expect(await store.query('SELECT id FROM items')).toEqual([{ id: 3 }]);
  });

  it('runs its transactions one after the other; the app reads between them', async () => {
    const { store } = await fakeCordovaStore();
    await migrate(store, { tables: [] }, [{ op: 'createTable', table: ITEMS }]);
    const seen: string[] = [];
    const slow = store.transaction(async (tx) => {
      await tx.putRow(ITEMS, { id: 1, label: 'first' });
      await new Promise((r) => setTimeout(r, 20));
      await tx.putRow(ITEMS, { id: 2, label: 'first' });
      seen.push('first');
    });
    const read = store.query('SELECT count(*) AS n FROM items').then((rows) => seen.push(`read ${rows[0]!.n}`));
    const second = store.transaction(async (tx) => {
      await tx.putRow(ITEMS, { id: 2, label: 'second' });
      seen.push('second');
    });
    await Promise.all([slow, read, second]);
    expect(seen).toEqual(['first', 'read 2', 'second']);
    expect(await store.query('SELECT label FROM items ORDER BY id')).toEqual([{ label: 'first' }, { label: 'second' }]);
    // The app's own tables.
    await store.execute('CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)');
    expect(await store.execute('INSERT INTO notes (text) VALUES (?)', ['hello'])).toEqual({ rowsAffected: 1, insertId: 1 });
  });

  it('renames, adds, drops and changes columns with the rows kept', async () => {
    const { store, db } = await fakeCordovaStore();
    let schema = await migrate(store, { tables: [] }, [{ op: 'createTable', table: ITEMS }]);
    await store.transaction((tx) => tx.putRow(ITEMS, { id: 1, label: 'One', weight: 2.5 }));
    schema = await migrate(store, schema, [
      { op: 'renameTable', table: 'items', to: 'goods' },
      { op: 'renameColumn', table: 'goods', column: 'label', to: 'title' },
      { op: 'dropColumn', table: 'goods', column: 'picture' },
      { op: 'addColumn', table: 'goods', column: { name: 'note', type: { kind: 'text' }, nullable: true, required: false, direction: 'twoWay' } },
      { op: 'alterColumn', table: 'goods', column: { name: 'weight', type: { kind: 'string', maxLength: 10 }, nullable: true, required: false, direction: 'twoWay' } },
    ]);
    const goods = schema.tables[0]!;
    expect(db.prepare("SELECT name, type FROM pragma_table_info('goods')").all()).toEqual([
      { name: 'id', type: 'INTEGER' },
      { name: 'title', type: 'TEXT' },
      { name: 'active', type: 'INTEGER' },
      { name: 'price', type: 'TEXT' },
      { name: 'weight', type: 'TEXT' },
      { name: 'seen', type: 'TEXT' },
      { name: 'note', type: 'TEXT' },
    ]);
    expect(await store.transaction((tx) => tx.getRow(goods, { id: 1 }))).toMatchObject({ id: 1, title: 'One', weight: '2.5', note: null });
  });

  it('moves keys and references, and keeps its outbox in order', async () => {
    const { store, db } = await fakeCordovaStore();
    await migrate(store, { tables: [] }, [{ op: 'createTable', table: ITEMS }]);
    await store.transaction(async (tx) => {
      await tx.putRow(ITEMS, { id: -1, label: 'a' });
      await tx.putRow(ITEMS, { id: 5, label: 'b', weight: -1 });
      await tx.changeKey(ITEMS, { id: -1 }, { id: 7 });
      await tx.replaceValue(ITEMS, 'weight', -1, 7);
      await tx.addOutbox('items', '[7]', { op: 'insert', table: 'items', row: { id: 7 }, changedAt: '2026-12-15T10:00:00Z' });
      await tx.addOutbox('items', '[5]', { op: 'delete', table: 'items', key: { id: 5 }, base: {}, changedAt: '2026-12-15T10:00:01Z' });
      await tx.addOutbox('items', '[9]', { op: 'delete', table: 'items', key: { id: 9 }, base: {}, changedAt: '2026-12-15T10:00:02Z' });
      expect(await tx.assignBatch('b1', 1)).toBe(1);
    });
    const { keys, unsent, batch, count } = await store.transaction(async (tx) => ({
      keys: await tx.keys(ITEMS),
      unsent: (await tx.outbox({ unsent: true })).map((e) => e.rowId),
      batch: (await tx.outbox({ batchId: 'b1' })).map((e) => e.change.op),
      count: await tx.outboxCount(),
    }));
    expect(keys).toEqual(expect.arrayContaining([{ id: 7 }, { id: 5 }]));
    expect(db.prepare('SELECT weight FROM items WHERE id = 5').pluck().get()).toBe(7);
    expect(unsent).toEqual(['[5]', '[9]']);
    expect(batch).toEqual(['insert']);
    expect(count).toBe(3);
    const seqs = await store.transaction(async (tx) => (await tx.outbox({ unsent: true })).map((e) => e.seq));
    await store.transaction((tx) => tx.deleteOutbox(seqs));
    expect(await store.transaction((tx) => tx.outboxCount())).toBe(1);
  });
});
