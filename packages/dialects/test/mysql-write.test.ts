import { afterEach, describe, expect, it } from 'vitest';
import type { LogicalType } from '@sync-link/protocol';
import { createDialect, DialectError, type Dialect, type TypedValue } from '../src';
import { createTestTarget, mysqlServer, type TestTarget } from './targets';

const server = mysqlServer();

let target: TestTarget | undefined;
let dialect: Dialect | undefined;
afterEach(async () => {
  await dialect?.close();
  dialect = undefined;
  await target?.close();
  target = undefined;
});

async function setUp(extraSql = '') {
  target = await createTestTarget({ type: 'mysql', extraSql });
  dialect = createDialect(target.settings);
  await dialect.connect();
  return { d: dialect, sql: target.sql };
}

const customers = { schema: null, name: 'customers' };
const workOrders = { schema: null, name: 'work_orders' };
const products = { schema: null, name: 'products' };
const int: LogicalType = { kind: 'int64' };
const text: LogicalType = { kind: 'text' };
const v = (column: string, type: LogicalType, value: TypedValue['value']): TypedValue => ({ column, type, value });

describe.skipIf(!server)('mysql: write sessions', () => {
  it('inserts, updates and deletes in one transaction, recorded with the origin', async () => {
    const { d, sql } = await setUp();
    await d.installTracking(customers);
    const key = await d.session('device-1', async (s) => {
      // The database assigns the key (auto-increment column).
      const inserted = await s.insert(customers, [v('name', text, 'New'), v('region_id', int, 1)], ['id']);
      const row = await s.readRow(customers, [v('id', int, 1)], ['name']);
      await s.update(customers, row!.key, [v('name', text, 'Changed')]);
      await s.delete(customers, { columns: ['id'], values: [2n] });
      return inserted;
    });
    expect(key).toEqual({ columns: ['id'], values: [4n] });
    expect(await sql.all('SELECT id, name FROM customers ORDER BY id')).toEqual([
      { id: 1, name: 'Changed' },
      { id: 3, name: 'Hotel Sonnenhof' },
      { id: 4, name: 'New' },
    ]);
    await d.trackingStatus();
    expect(await sql.all(`SELECT id, _sl_origin FROM ${sql.meta('_sl_track_customers')} ORDER BY id`)).toEqual([
      { id: 1, _sl_origin: 'device-1' },
      { id: 2, _sl_origin: 'device-1' },
      { id: 4, _sl_origin: 'device-1' },
    ]);
    // The origin ends with the session: later writes on the same pooled connections are anyone's.
    await d.session(null, (s) => s.update(customers, { columns: ['id'], values: [1n] }, [v('name', text, 'Admin')]));
    await d.trackingStatus();
    expect(await sql.column(`SELECT _sl_origin FROM ${sql.meta('_sl_track_customers')} WHERE id = 1`)).toEqual([null]);
  });

  it('inserts with all key values given, and into tables without columns to give', async () => {
    const { d } = await setUp('CREATE TABLE counters (id INT AUTO_INCREMENT PRIMARY KEY, n INT NOT NULL DEFAULT 0);');
    await d.session('dev', async (s) => {
      expect(await s.insert(products, [v('sku', text, 'new-1'), v('name', text, 'N'), v('price', text, '1')], ['sku'])).toEqual({ columns: ['sku'], values: ['new-1'] });
      expect(await s.insert({ schema: null, name: 'counters' }, [], ['id'])).toEqual({ columns: ['id'], values: [1] });
    });
  });

  it('reads rows by the key devices know, with values and the last recorded change', async () => {
    const { d, sql } = await setUp();
    await d.installTracking(workOrders);
    await sql.exec(`INSERT INTO work_orders (id, customer_id, status, updated_at) VALUES ('abcdef00-0000-4000-8000-000000000001', 1, 'open', '2026-12-15 10:00:00')`);
    await d.trackingStatus();
    await d.session(null, async (s) => {
      const id: LogicalType = { kind: 'string', maxLength: 36 };
      // Text keys compare by the column's collation (case-insensitive here, as MySQL's default).
      const row = await s.readRow(workOrders, [v('id', id, 'ABCDEF00-0000-4000-8000-000000000001')], ['status', 'updated_at']);
      expect(row).toEqual({
        key: { columns: ['id'], values: ['abcdef00-0000-4000-8000-000000000001'] },
        values: ['open', '2026-12-15 10:00:00'],
        changedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      });
      expect((await s.readRow(workOrders, [v('id', id, '6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11')], []))?.changedAt).toBeNull();
      expect(await s.readRow(workOrders, [v('id', id, '00000000-0000-4000-8000-000000000000')], [])).toBeNull();

      await s.update(workOrders, row!.key, [v('updated_at', { kind: 'datetime' }, '2026-12-16T08:30:00Z'), v('scheduled_on', { kind: 'date' }, '2027-01-02')]);
      expect(await s.matches(workOrders, row!.key, { sql: ['customer_id = ', ''], params: [1] })).toBe(true);
      expect(await s.matches(workOrders, row!.key, { sql: ['customer_id = ', ''], params: [2] })).toBe(false);
      expect(await s.matches(workOrders, row!.key, null)).toBe(true);
    });
    expect(await sql.get(`SELECT updated_at, scheduled_on FROM work_orders WHERE id = 'abcdef00-0000-4000-8000-000000000001'`)).toEqual({
      updated_at: '2026-12-16 08:30:00',
      scheduled_on: '2027-01-02',
    });
  });

  it("stores every logical type its database's way", async () => {
    const { d, sql } = await setUp('CREATE TABLE kinds (id INT PRIMARY KEY, flag BOOLEAN, bit BIT(1), at DATETIME(3), stamp TIMESTAMP(3) NULL, big BIGINT, t TIME);');
    await d.session('dev', async (s) => {
      await s.insert(
        products,
        [v('sku', text, 'BIN-1'), v('name', text, 'Bytes'), v('price', { kind: 'decimal', precision: 10, scale: 2 }, '1.5'), v('stock', { kind: 'int32' }, 7), v('picture', { kind: 'binary' }, 'AAEC')],
        ['sku'],
      );
      await s.insert(
        { schema: null, name: 'kinds' },
        [
          v('id', { kind: 'int32' }, 1),
          v('flag', { kind: 'bool' }, true),
          v('bit', { kind: 'bool' }, true),
          v('at', { kind: 'datetime' }, '2026-12-15T12:30:00.250+02:00'),
          v('stamp', { kind: 'datetime' }, '2026-12-15T10:30:00.250Z'),
          v('big', int, '9007199254740993'),
          v('t', { kind: 'time' }, '08:30:00'),
        ],
        ['id'],
      );
    });
    expect(await sql.raw(`SELECT price, stock, picture FROM products WHERE sku = 'BIN-1'`)).toEqual([['1.50', 7, Buffer.from([0, 1, 2])]]);
    expect(await sql.raw(`SELECT flag, IF(bit = 1, 'set', 'clear'), at, stamp, big, t FROM kinds`)).toEqual([[1, 'set', '2026-12-15 10:30:00.250', '2026-12-15 10:30:00.250', 9007199254740993n, '08:30:00']]);
  });

  it('undoes only the change the database refuses', async () => {
    const { d, sql } = await setUp();
    await d.session('device-1', async (s) => {
      await s.change(() => s.update(customers, { columns: ['id'], values: [1n] }, [v('name', text, 'Kept')]));
      const refused = s.change(async () => {
        await s.update(customers, { columns: ['id'], values: [2n] }, [v('name', text, 'Undone')]);
        await s.update(customers, { columns: ['id'], values: [2n] }, [v('region_id', int, 99)]);
      });
      await expect(refused).rejects.toMatchObject({ code: 'write_failed', message: expect.stringMatching(/foreign key/i) });
      await expect(s.change(() => s.insert(customers, [v('name', text, null)], ['id']))).rejects.toMatchObject({ code: 'write_failed' });
      await expect(s.change(() => s.update(customers, { columns: ['id'], values: [1n] }, [v('region_id', int, 'many')]))).rejects.toMatchObject({ code: 'write_failed' });
      await expect(s.change(() => s.update(customers, { columns: ['id'], values: [1n] }, [v('phone', text, 'x'.repeat(31))]))).rejects.toMatchObject({ code: 'write_failed' });
      // The transaction goes on after a refused change.
      await s.change(() => s.update(customers, { columns: ['id'], values: [3n] }, [v('name', text, 'Also kept')]));
    });
    expect(await sql.column('SELECT name FROM customers ORDER BY id')).toEqual(['Kept', 'Garage Schmidt', 'Also kept']);
  });

  it("refuses a change an application's trigger rejects", async () => {
    const { d } = await setUp(`CREATE TRIGGER no_negative BEFORE UPDATE ON products FOR EACH ROW BEGIN IF NEW.stock < 0 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'stock below zero'; END IF; END`);
    await d.session('dev', async (s) => {
      await expect(s.change(() => s.update(products, { columns: ['sku'], values: ['FLT-100'] }, [v('stock', { kind: 'int32' }, -1)]))).rejects.toMatchObject({
        code: 'write_failed',
        message: 'stock below zero',
      });
    });
  });

  it('rolls back everything when the session fails', async () => {
    const { d, sql } = await setUp();
    await expect(
      d.session('device-1', async (s) => {
        await s.update(customers, { columns: ['id'], values: [1n] }, [v('name', text, 'Never')]);
        await s.saveBatchResult('device-1', 'b1', '[]');
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await sql.column('SELECT name FROM customers WHERE id = 1')).toEqual(['Bakery Miller']);
    expect(await sql.column(`SELECT count(*) FROM ${sql.meta('_sl_batches')}`)).toEqual([0]);
    await expect(d.session(null, (s) => s.change(() => s.update(customers, { columns: ['id'], values: [1n] }, [v('nope', text, 'x')])))).rejects.toMatchObject({
      code: 'table_missing',
    });
  });

  it('keeps batch results and temporary keys, per table', async () => {
    const { d } = await setUp();
    await d.session('dev', async (s) => {
      expect(await s.batchResult('dev', 'b1')).toBeNull();
      await s.saveBatchResult('dev', 'b1', '{"x":1}');
      await s.saveMappedKey('dev', customers, '-1', '4');
      await s.saveMappedKey('dev', products, '-1', '"X"');
    });
    await d.session('dev', async (s) => {
      expect(await s.batchResult('dev', 'b1')).toBe('{"x":1}');
      expect(await s.batchResult('other', 'b1')).toBeNull();
      expect(await s.batchResult('dev', 'B1')).toBeNull();
      expect(await s.mappedKey('dev', customers, '-1')).toBe('4');
      expect(await s.mappedKey('dev', products, '-1')).toBe('"X"');
      expect(await s.mappedKey('dev', customers, '-2')).toBeNull();
      await expect(s.saveBatchResult('dev', 'b1', '{}')).rejects.toBeInstanceOf(DialectError);
    });
  });

  it('applies a batch sent twice at the same time once: the second waits, then finds the result', async () => {
    const { d, sql } = await setUp();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const apply = (wait: boolean) =>
      d.session('dev', async (s) => {
        const done = await s.batchResult('dev', 'b1');
        if (done) return done;
        await s.insert(customers, [v('name', text, 'Once'), v('region_id', int, 1)], ['id']);
        if (wait) await gate;
        await s.saveBatchResult('dev', 'b1', 'applied');
        return 'first';
      });
    const first = apply(true);
    await new Promise((r) => setTimeout(r, 100));
    const second = apply(false);
    await new Promise((r) => setTimeout(r, 100));
    release();
    expect(await Promise.all([first, second])).toEqual(['first', 'applied']);
    expect(await sql.column(`SELECT count(*) FROM customers WHERE name = 'Once'`)).toEqual([1]);
  });

  it('locks the rows it read until the session ends, and readers never see its uncommitted changes', async () => {
    const { d, sql } = await setUp();
    await d.installTracking(customers);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const session = d.session('dev', async (s) => {
      const row = await s.readRow(customers, [v('id', int, 1)], ['name']);
      await s.update(customers, row!.key, [v('name', text, 'Uncommitted')]);
      await gate;
      throw new Error('rolled back');
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(await d.snapshotRows({ table: customers, columns: ['name'], key: ['id'], after: null, filter: null, limit: 1 })).toEqual([['Bakery Miller']]);
    const other = await target!.connect();
    await other.exec('SET SESSION innodb_lock_wait_timeout = 1');
    await expect(other.run(`UPDATE customers SET name = 'Other' WHERE id = 1`)).rejects.toThrow(/lock/i);
    release();
    await expect(session).rejects.toThrow('rolled back');
    expect((await d.readChanges([{ table: customers, columns: ['id'], key: ['id'], filter: null }], 0, 10)).changes).toEqual([]);
    await other.run(`UPDATE customers SET name = 'Other' WHERE id = 1`);
    expect(await sql.column('SELECT name FROM customers WHERE id = 1')).toEqual(['Other']);
  });
});
