import { afterEach, describe, expect, it } from 'vitest';
import type { LogicalType } from '@sync-link/protocol';
import { createDialect, DialectError, type Dialect, type TypedValue, type WriteSession } from '../src';
import { createTestTarget, mssqlServer, type TestTarget } from './targets';

const server = mssqlServer();

let target: TestTarget | undefined;
let dialect: Dialect | undefined;
afterEach(async () => {
  await dialect?.close();
  dialect = undefined;
  await target?.close();
  target = undefined;
});

async function setUp(extraSql = '') {
  target = await createTestTarget({ type: 'mssql', extraSql });
  dialect = createDialect(target.settings);
  await dialect.connect();
  return { d: dialect, sql: target.sql };
}

const customers = { schema: null, name: 'customers' };
const workOrders = { schema: 'dbo', name: 'work_orders' };
const products = { schema: null, name: 'products' };
const int: LogicalType = { kind: 'int64' };
const text: LogicalType = { kind: 'text' };
const guid: LogicalType = { kind: 'guid' };
const v = (column: string, type: LogicalType, value: TypedValue['value']): TypedValue => ({ column, type, value });

/** What the server makes of a change (services/push.ts): refused changes are results; anything else ends the session. */
const outcome = (s: WriteSession, work: () => Promise<unknown>) =>
  s.change(work).then(
    () => 'applied',
    (err: unknown) => (err instanceof DialectError && err.code === 'write_failed' ? `refused: ${err.message}` : Promise.reject(err)),
  );

describe.skipIf(!server)('mssql: write sessions', () => {
  it('inserts, updates and deletes in one transaction, recorded with the origin', async () => {
    const { d, sql } = await setUp();
    await d.installTracking(customers);
    const key = await d.session('device-1', async (s) => {
      // The database assigns the key (identity column), returned through the tracked table's trigger.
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

  it('inserts with all key values given, with keys the database makes, and into tables without columns to give', async () => {
    const { d } = await setUp('CREATE TABLE counters (id int IDENTITY PRIMARY KEY, n int NOT NULL DEFAULT 0); CREATE TABLE notes (id uniqueidentifier PRIMARY KEY DEFAULT NEWID(), text nvarchar(10));');
    await d.session('dev', async (s) => {
      expect(await s.insert(products, [v('sku', text, 'new-1'), v('name', text, 'N'), v('price', text, '1')], ['sku'])).toEqual({ columns: ['sku'], values: ['new-1'] });
      expect(await s.insert({ schema: null, name: 'counters' }, [], ['id'])).toEqual({ columns: ['id'], values: [1] });
      expect(await s.insert({ schema: null, name: 'notes' }, [v('text', text, 'x')], ['id'])).toEqual({ columns: ['id'], values: [expect.stringMatching(/^[0-9A-F-]{36}$/)] });
    });
  });

  it('reads rows by the key devices know, with values and the last recorded change', async () => {
    const { d, sql } = await setUp();
    await d.installTracking(workOrders);
    await sql.exec(`INSERT INTO work_orders (id, customer_id, status, updated_at) VALUES ('ABCDEF00-0000-4000-8000-000000000001', 1, 'open', '2026-12-15T10:00:00')`);
    await d.trackingStatus();
    await d.session(null, async (s) => {
      // Devices send guids in lower case; the database writes them its way.
      const row = await s.readRow(workOrders, [v('id', guid, 'abcdef00-0000-4000-8000-000000000001')], ['status', 'updated_at']);
      expect(row).toEqual({
        key: { columns: ['id'], values: ['ABCDEF00-0000-4000-8000-000000000001'] },
        values: ['open', '2026-12-15T10:00:00'],
        changedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      });
      expect((await s.readRow(workOrders, [v('id', guid, '6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11')], []))?.changedAt).toBeNull();
      expect(await s.readRow(workOrders, [v('id', guid, '00000000-0000-4000-8000-000000000000')], [])).toBeNull();

      await s.update(workOrders, row!.key, [v('updated_at', { kind: 'datetime' }, '2026-12-16T08:30:00Z'), v('scheduled_on', { kind: 'date' }, '2027-01-02')]);
      expect(await s.matches(workOrders, row!.key, { sql: ['customer_id = ', ''], params: [1] })).toBe(true);
      expect(await s.matches(workOrders, row!.key, { sql: ['customer_id = ', ''], params: [2] })).toBe(false);
      expect(await s.matches(workOrders, row!.key, null)).toBe(true);
    });
    expect(
      await sql.get(`SELECT CONVERT(varchar(30), updated_at, 126) AS updated_at, CONVERT(char(10), scheduled_on, 23) AS scheduled_on FROM work_orders WHERE id = 'abcdef00-0000-4000-8000-000000000001'`),
    ).toEqual({ updated_at: '2026-12-16T08:30:00', scheduled_on: '2027-01-02' });
  });

  it("stores every logical type its database's way", async () => {
    const { d, sql } = await setUp('CREATE TABLE kinds (id int PRIMARY KEY, flag bit, at datetime2(3), stamp datetimeoffset(3), legacy datetime, big bigint, amount money, t time, t0 time(0));');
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
          v('at', { kind: 'datetime' }, '2026-12-15T12:30:00.250+02:00'),
          v('stamp', { kind: 'datetime' }, '2026-12-15T10:30:00.250Z'),
          v('legacy', { kind: 'datetime' }, '2026-12-15T10:30:00'),
          v('big', int, '9007199254740993'),
          v('amount', { kind: 'decimal', precision: 19, scale: 4 }, '12.3456'),
          v('t', { kind: 'time' }, '08:30:00.123456789'),
          v('t0', { kind: 'time' }, '17:45'),
        ],
        ['id'],
      );
    });
    expect(await sql.raw(`SELECT CONVERT(varchar(20), price), stock, picture FROM products WHERE sku = 'BIN-1'`)).toEqual([['1.50', 7, Buffer.from([0, 1, 2])]]);
    expect(
      await sql.raw(
        `SELECT flag, CONVERT(varchar(30), at, 126), CONVERT(varchar(40), stamp, 127), CONVERT(varchar(30), legacy, 126), big, CONVERT(varchar(30), amount, 2), CONVERT(varchar(16), t, 121), CONVERT(varchar(16), t0, 121) FROM kinds`,
      ),
    ).toEqual([[true, '2026-12-15T10:30:00.250', '2026-12-15T10:30:00.250Z', '2026-12-15T10:30:00', 9007199254740993n, '12.3456', '08:30:00.1234567', '17:45:00']]);
  });

  it('undoes only the change the database refuses', async () => {
    const { d, sql } = await setUp();
    const results = await d.session('device-1', async (s) => {
      const o = (work: () => Promise<unknown>) => outcome(s, work);
      return [
        await o(() => s.update(customers, { columns: ['id'], values: [1n] }, [v('name', text, 'Kept')])),
        await o(async () => {
          await s.update(customers, { columns: ['id'], values: [2n] }, [v('name', text, 'Undone')]);
          await s.update(customers, { columns: ['id'], values: [2n] }, [v('region_id', int, 99)]);
        }),
        await o(() => s.insert(customers, [v('name', text, null)], ['id'])),
        await o(() => s.update(customers, { columns: ['id'], values: [1n] }, [v('region_id', int, 'many')])),
        await o(() => s.update(customers, { columns: ['id'], values: [1n] }, [v('phone', text, 'x'.repeat(31))])),
        await o(() => s.insert(products, [v('sku', text, 'FLT-100'), v('name', text, 'Dup'), v('price', text, '1')], ['sku'])),
        // The transaction goes on after a refused change.
        await o(() => s.update(customers, { columns: ['id'], values: [3n] }, [v('name', text, 'Also kept')])),
      ];
    });
    expect(results).toEqual([
      'applied',
      expect.stringMatching(/refused: .*FOREIGN KEY/i),
      expect.stringMatching(/refused: .*NULL/),
      expect.stringMatching(/refused: .*conver/i),
      expect.stringMatching(/refused: .*truncated/i),
      expect.stringMatching(/refused: .*(duplicate key|PRIMARY KEY)/i),
      'applied',
    ]);
    expect(await sql.column('SELECT name FROM customers ORDER BY id')).toEqual(['Kept', 'Garage Schmidt', 'Also kept']);
  });

  it("refuses a change an application's trigger rejects, and applies the others (the refusal ends SQL Server's transaction)", async () => {
    const { d, sql } = await setUp(`
      EXEC ('CREATE TRIGGER no_negative ON products AFTER UPDATE AS IF EXISTS (SELECT 1 FROM inserted WHERE stock < 0) THROW 50001, ''stock below zero'', 1;');
      EXEC ('CREATE TRIGGER no_empty ON customers AFTER UPDATE AS IF EXISTS (SELECT 1 FROM inserted WHERE name = '''') BEGIN RAISERROR(''name missing'', 16, 1); ROLLBACK TRANSACTION; END');`);
    await d.installTracking(products);
    let runs = 0;
    const results = await d.session('dev', async (s) => {
      runs++;
      const o = (work: () => Promise<unknown>) => outcome(s, work);
      return [
        await o(() => s.update(products, { columns: ['sku'], values: ['FLT-100'] }, [v('stock', { kind: 'int32' }, 1)])),
        await o(() => s.update(products, { columns: ['sku'], values: ['VLV-220'] }, [v('stock', { kind: 'int32' }, -1)])),
        await o(() => s.update(customers, { columns: ['id'], values: [1n] }, [v('name', text, '')])),
        await o(() => s.update(products, { columns: ['sku'], values: ['SRV-HR'] }, [v('stock', { kind: 'int32' }, 3)])),
      ];
    });
    expect(results).toEqual(['applied', 'refused: stock below zero', 'refused: name missing', 'applied']);
    expect(runs).toBe(3);
    expect(await sql.all('SELECT sku, stock FROM products ORDER BY sku')).toEqual([
      { sku: 'FLT-100', stock: 1 },
      { sku: 'SRV-HR', stock: 3 },
      { sku: 'VLV-220', stock: 120 },
    ]);
    expect(await sql.column('SELECT name FROM customers WHERE id = 1')).toEqual(['Bakery Miller']);
    // Recorded once, with the device's origin.
    await d.trackingStatus();
    expect(await sql.all(`SELECT sku, _sl_origin FROM ${sql.meta('_sl_track_products')} ORDER BY sku`)).toEqual([
      { sku: 'FLT-100', _sl_origin: 'dev' },
      { sku: 'SRV-HR', _sl_origin: 'dev' },
    ]);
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
      await s.saveMappedKey('dev', products, '-1', '"Y"');
    });
    await d.session('dev', async (s) => {
      expect(await s.batchResult('dev', 'b1')).toBe('{"x":1}');
      expect(await s.batchResult('other', 'b1')).toBeNull();
      expect(await s.batchResult('dev', 'B1')).toBeNull();
      expect(await s.mappedKey('dev', customers, '-1')).toBe('4');
      expect(await s.mappedKey('dev', { schema: 'dbo', name: 'products' }, '-1')).toBe('"Y"');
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
    await new Promise((r) => setTimeout(r, 200));
    const second = apply(false);
    await new Promise((r) => setTimeout(r, 200));
    release();
    expect(await Promise.all([first, second])).toEqual(['first', 'applied']);
    expect(await sql.column(`SELECT count(*) FROM customers WHERE name = 'Once'`)).toEqual([1]);
  });

  it('locks the rows it read until the session ends; its changes stay invisible to snapshot readers', async () => {
    const { d, sql } = await setUp('ALTER DATABASE CURRENT SET ALLOW_SNAPSHOT_ISOLATION ON;');
    await d.installTracking(customers);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const session = d.session('dev', async (s) => {
      const row = await s.readRow(customers, [v('id', int, 1)], ['name']);
      await s.update(customers, row!.key, [v('name', text, 'Uncommitted')]);
      await gate;
      throw new Error('rolled back');
    });
    await new Promise((r) => setTimeout(r, 200));
    const other = await target!.connect();
    await other.exec('SET LOCK_TIMEOUT 1000');
    await expect(other.run(`UPDATE customers SET name = 'Other' WHERE id = 1`)).rejects.toThrow(/lock/i);
    expect((await d.readChanges([{ table: customers, columns: ['id'], key: ['id'], filter: null }], 0, 10)).changes).toEqual([]);
    release();
    await expect(session).rejects.toThrow('rolled back');
    expect((await d.readChanges([{ table: customers, columns: ['id'], key: ['id'], filter: null }], 0, 10)).changes).toEqual([]);
    await other.run(`UPDATE customers SET name = 'Other' WHERE id = 1`);
    expect(await sql.column('SELECT name FROM customers WHERE id = 1')).toEqual(['Other']);
  });
});
