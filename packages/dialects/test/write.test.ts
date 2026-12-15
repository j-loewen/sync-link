import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LogicalType } from '@sync-link/protocol';
import { createDialect, DialectError, type TypedValue } from '../src';
import type { SqliteDialect } from '../src/sqlite';

const SAMPLE = fs.readFileSync(path.resolve(__dirname, '../../../samples/sample.sql'), 'utf8');

let dir: string;
let dialect: SqliteDialect | undefined;
let app: Database.Database | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-link-write-'));
});
afterEach(async () => {
  app?.close();
  app = undefined;
  await dialect?.close();
  dialect = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

async function setUp() {
  const file = path.join(dir, 'sample.db');
  const db = new Database(file);
  db.exec(SAMPLE);
  db.close();
  dialect = createDialect({ type: 'sqlite', file }) as SqliteDialect;
  await dialect.connect();
  app = new Database(file);
  return { d: dialect, app };
}

const customers = { schema: null, name: 'customers' };
const workOrders = { schema: null, name: 'work_orders' };
const int: LogicalType = { kind: 'int64' };
const text: LogicalType = { kind: 'text' };
const v = (column: string, type: LogicalType, value: TypedValue['value']): TypedValue => ({ column, type, value });

describe('sqlite: write sessions', () => {
  it('inserts, updates and deletes in one transaction, recorded with the origin', async () => {
    const { d, app } = await setUp();
    await d.installTracking(customers);
    const key = await d.session('device-1', async (s) => {
      // The database assigns the key (INTEGER PRIMARY KEY).
      const inserted = await s.insert(customers, [v('name', text, 'New'), v('region_id', int, 1)], ['id']);
      const row = await s.readRow(customers, [v('id', int, 1)], ['name']);
      await s.update(customers, row!.key, [v('name', text, 'Changed')]);
      await s.delete(customers, { columns: ['id'], values: [2n] });
      return inserted;
    });
    expect(key).toEqual({ columns: ['id'], values: [4n] });
    expect(app.prepare('SELECT id, name, created_at FROM customers ORDER BY id').all()).toEqual([
      { id: 1, name: 'Changed', created_at: expect.any(String) },
      { id: 3, name: 'Hotel Sonnenhof', created_at: expect.any(String) },
      { id: 4, name: 'New', created_at: expect.any(String) },
    ]);
    expect(app.prepare('SELECT id, _sl_origin FROM _sl_track_customers ORDER BY _sl_version').all()).toEqual([
      { id: 4, _sl_origin: 'device-1' },
      { id: 1, _sl_origin: 'device-1' },
      { id: 2, _sl_origin: 'device-1' },
    ]);
    expect(app.prepare('SELECT origin FROM _sl_state').pluck().get()).toBeNull();

    // Without origin: like any other application's change.
    await d.session(null, (s) => s.update(customers, { columns: ['id'], values: [1n] }, [v('name', text, 'Admin')]));
    expect(app.prepare('SELECT _sl_origin FROM _sl_track_customers WHERE id = 1').pluck().get()).toBeNull();
  });

  it('reads rows by the key devices know, with values and the last recorded change', async () => {
    const { d, app } = await setUp();
    await d.installTracking(workOrders);
    app.exec(`INSERT INTO work_orders (id, customer_id, status, updated_at) VALUES ('ABCDEF00-0000-4000-8000-000000000001', 1, 'open', '2026-12-15 10:00:00')`);
    await d.session(null, async (s) => {
      const guid: LogicalType = { kind: 'guid' };
      const row = await s.readRow(workOrders, [v('id', guid, 'abcdef00-0000-4000-8000-000000000001')], ['status', 'updated_at']);
      expect(row).toEqual({
        key: { columns: ['id'], values: ['ABCDEF00-0000-4000-8000-000000000001'] },
        values: ['open', '2026-12-15 10:00:00'],
        changedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      });
      // Not changed since tracking was installed: no time recorded.
      expect((await s.readRow(workOrders, [v('id', guid, '6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11')], []))?.changedAt).toBeNull();
      expect(await s.readRow(workOrders, [v('id', guid, '00000000-0000-4000-8000-000000000000')], [])).toBeNull();

      // Values are stored SQLite's way.
      await s.update(workOrders, row!.key, [v('updated_at', { kind: 'datetime' }, '2026-12-16T08:30:00')]);
      expect(await s.matches(workOrders, row!.key, { sql: ['customer_id = ', ''], params: [1] })).toBe(true);
      expect(await s.matches(workOrders, row!.key, { sql: ['customer_id = ', ''], params: [2] })).toBe(false);
      expect(await s.matches(workOrders, row!.key, null)).toBe(true);
    });
    expect(app.prepare(`SELECT updated_at FROM work_orders WHERE id LIKE 'ABCDEF00%'`).pluck().get()).toBe('2026-12-16 08:30:00');
  });

  it('undoes only the change the database refuses', async () => {
    const { d, app } = await setUp();
    await d.session('device-1', async (s) => {
      await s.change(() => s.update(customers, { columns: ['id'], values: [1n] }, [v('name', text, 'Kept')]));
      const refused = s.change(async () => {
        await s.update(customers, { columns: ['id'], values: [2n] }, [v('name', text, 'Undone')]);
        // Foreign keys apply on sync-link's connection: no such region.
        await s.update(customers, { columns: ['id'], values: [2n] }, [v('region_id', int, 99)]);
      });
      await expect(refused).rejects.toMatchObject({ code: 'write_failed', message: expect.stringMatching(/FOREIGN KEY/) });
      await expect(s.change(() => s.insert(customers, [v('name', text, null)], ['id']))).rejects.toMatchObject({ code: 'write_failed' });
    });
    expect(app.prepare('SELECT name FROM customers WHERE id IN (1, 2) ORDER BY id').pluck().all()).toEqual(['Kept', 'Garage Schmidt']);
  });

  it('rolls back everything when the session fails', async () => {
    const { d, app } = await setUp();
    await expect(
      d.session('device-1', async (s) => {
        await s.update(customers, { columns: ['id'], values: [1n] }, [v('name', text, 'Never')]);
        await s.saveBatchResult('device-1', 'b1', '[]');
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(app.prepare('SELECT name FROM customers WHERE id = 1').pluck().get()).toBe('Bakery Miller');
    // Even the objects the session created are gone.
    expect(app.prepare(`SELECT count(*) FROM sqlite_master WHERE name = '_sl_batches'`).pluck().get()).toBe(0);
    // A column the table does not have: the profile does not fit (not the change's fault).
    await expect(d.session(null, (s) => s.change(() => s.update(customers, { columns: ['id'], values: [1n] }, [v('nope', text, 'x')])))).rejects.toMatchObject({
      code: 'table_missing',
    });
  });

  it('keeps batch results and temporary keys', async () => {
    const { d } = await setUp();
    await d.session('dev', async (s) => {
      expect(await s.batchResult('dev', 'b1')).toBeNull();
      await s.saveBatchResult('dev', 'b1', '{"x":1}');
      await s.saveMappedKey('dev', customers, '-1', '4');
    });
    await d.session('dev', async (s) => {
      expect(await s.batchResult('dev', 'b1')).toBe('{"x":1}');
      expect(await s.batchResult('other', 'b1')).toBeNull();
      expect(await s.mappedKey('dev', customers, '-1')).toBe('4');
      expect(await s.mappedKey('dev', customers, '-2')).toBeNull();
      await expect(s.saveBatchResult('dev', 'b1', '{}')).rejects.toBeInstanceOf(DialectError);
    });
  });

  it('lets nothing else use the connection while a session is open', async () => {
    const { d } = await setUp();
    await d.installTracking(customers);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const session = d.session('dev', async (s) => {
      await s.update(customers, { columns: ['id'], values: [1n] }, [v('name', text, 'Uncommitted')]);
      await gate;
      throw new Error('rolled back');
    });
    // Waits for the session: never sees its uncommitted change.
    const read = d.snapshotRows({ table: customers, columns: ['name'], key: ['id'], after: null, filter: null, limit: 1 });
    release();
    await expect(session).rejects.toThrow('rolled back');
    expect(await read).toEqual([['Bakery Miller']]);
    expect((await d.readChanges([{ table: customers, columns: ['id'], key: ['id'], filter: null }], 0, 10)).changes).toEqual([]);
  });
});
