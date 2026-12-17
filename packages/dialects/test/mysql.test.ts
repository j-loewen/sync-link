import { afterEach, describe, expect, it } from 'vitest';
import { createDialect, DialectError, type Dialect, type MysqlSettings } from '../src';
import { hasPlaceholder } from '../src/mysql/sql';
import { mysqlLogicalType } from '../src/mysql/types';
import { mysqlDatetime } from '../src/mysql/write';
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

async function open(extraSql = '') {
  target = await createTestTarget({ type: 'mysql', extraSql });
  dialect = createDialect(target.settings);
  await dialect.connect();
  return { d: dialect, sql: target.sql, settings: target.settings as MysqlSettings };
}

const customers = { schema: null, name: 'customers' };
const filter = (sql: string[], params: (string | number | boolean | null)[] = []) => ({ sql, params });

describe('mysql: logical types and values', () => {
  it('maps the native types', () => {
    expect(mysqlLogicalType('int(11)')).toEqual({ kind: 'int32' });
    expect(mysqlLogicalType('int')).toEqual({ kind: 'int32' });
    expect(mysqlLogicalType('int unsigned')).toEqual({ kind: 'int64' });
    expect(mysqlLogicalType('smallint(5) unsigned')).toEqual({ kind: 'int32' });
    expect(mysqlLogicalType('bigint(20)')).toEqual({ kind: 'int64' });
    expect(mysqlLogicalType('bigint unsigned')).toEqual({ kind: 'decimal', precision: 20, scale: 0 });
    expect(mysqlLogicalType('tinyint(1)')).toEqual({ kind: 'bool' });
    expect(mysqlLogicalType('tinyint(4)')).toEqual({ kind: 'int32' });
    expect(mysqlLogicalType('bit(1)')).toEqual({ kind: 'bool' });
    expect(mysqlLogicalType('decimal(10,2)')).toEqual({ kind: 'decimal', precision: 10, scale: 2 });
    expect(mysqlLogicalType('double')).toEqual({ kind: 'float' });
    expect(mysqlLogicalType('varchar(30)')).toEqual({ kind: 'string', maxLength: 30 });
    expect(mysqlLogicalType('char(36)')).toEqual({ kind: 'string', maxLength: 36 });
    expect(mysqlLogicalType('longtext')).toEqual({ kind: 'text' });
    expect(mysqlLogicalType("enum('a','b')")).toEqual({ kind: 'text' });
    expect(mysqlLogicalType('json')).toEqual({ kind: 'text' });
    expect(mysqlLogicalType('datetime(3)')).toEqual({ kind: 'datetime' });
    expect(mysqlLogicalType('timestamp')).toEqual({ kind: 'datetime' });
    expect(mysqlLogicalType('date')).toEqual({ kind: 'date' });
    expect(mysqlLogicalType('uuid')).toEqual({ kind: 'guid' });
    expect(mysqlLogicalType('varbinary(16)')).toEqual({ kind: 'binary' });
    expect(mysqlLogicalType('longblob')).toEqual({ kind: 'binary' });
    // Devices cannot hold these.
    expect(mysqlLogicalType('time(3)')).toEqual({ kind: 'time' });
    expect(mysqlLogicalType('point')).toBeNull();
    expect(mysqlLogicalType('bit(8)')).toBeNull();
  });

  it('writes datetimes the way both MySQL and MariaDB take them (UTC, no zone)', () => {
    expect(mysqlDatetime('2026-12-15T10:00:00')).toBe('2026-12-15 10:00:00');
    expect(mysqlDatetime('2026-12-15T10:00:00.123Z')).toBe('2026-12-15 10:00:00.123');
    expect(mysqlDatetime('2026-12-15T10:00:00+00:00')).toBe('2026-12-15 10:00:00');
    expect(mysqlDatetime('2026-12-15T12:30:00+02:00')).toBe('2026-12-15 10:30:00.000');
    expect(mysqlDatetime('not a date')).toBe('not a date');
  });

  it('finds placeholders only outside literals and comments', () => {
    expect(hasPlaceholder('a = ?')).toBe(true);
    expect(hasPlaceholder("a = '?' AND b = \"?\" AND `c?` = 1 -- ?\n")).toBe(false);
    expect(hasPlaceholder("a = 'it''s ?' /* ? */ # ?")).toBe(false);
    expect(hasPlaceholder("a = 'x\\' ?'")).toBe(false);
  });
});

describe.skipIf(!server)('mysql: connecting', () => {
  it('reports the version', async () => {
    const { d } = await open();
    expect((await d.ping()).version).toMatch(/^(MySQL|MariaDB) \d+\.\d+/);
  });

  it('explains a wrong password, a missing database and an unreachable server', async () => {
    const { settings } = await open();
    const fails = async (s: Partial<MysqlSettings>) => {
      const d = createDialect({ ...settings, ...s });
      const err = await d.connect().catch((e: unknown) => e);
      await d.close();
      expect(err).toBeInstanceOf(DialectError);
      return err as DialectError;
    };
    expect(await fails({ password: 'wrong' })).toMatchObject({ code: 'db_access', message: expect.stringContaining(settings.user) });
    expect(await fails({ database: 'sl_no_such_database' })).toMatchObject({ code: 'db_not_found' });
    expect(await fails({ host: '127.0.0.1', port: 1 })).toMatchObject({ code: 'db_unavailable', message: expect.stringContaining('127.0.0.1:1') });
  });

  it('takes the connection from DB_URL, and never shows the password', async () => {
    const { settings } = await open();
    const url = `mysql://${settings.user}:${encodeURIComponent(settings.password)}@${settings.host}:${settings.port}/${settings.database}`;
    dialect = createDialect({ ...settings, url, host: 'ignored', password: '' });
    await dialect.connect();
    expect(dialect.target).toBe(`${settings.host}:${settings.port}/${settings.database}`);
    expect((await dialect.ping()).version).toMatch(/^(MySQL|MariaDB)/);
  });
});

describe.skipIf(!server)('mysql: introspection', () => {
  it("lists the connected database's tables, without sync-link's own", async () => {
    const { d } = await open('CREATE TABLE _sl_old (id int PRIMARY KEY); CREATE VIEW open_orders AS SELECT * FROM work_orders;');
    const names = (await d.introspect()).tables.map((t) => `${t.schema}.${t.name}`);
    expect(names).toEqual([
      'null.audit_log',
      'null.customers',
      'null.products',
      'null.regions',
      'null.technicians',
      'null.work_order_lines',
      'null.work_orders',
    ]);
  });

  it('describes columns, keys and types', async () => {
    const { d } = await open(`
      CREATE TABLE odd (id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, feeling ENUM('ok', 'bad'), data JSON, at TIMESTAMP NULL, t TIME,
        code VARCHAR(40), flag BIT(1), note VARCHAR(10) NOT NULL DEFAULT 'x', UNIQUE KEY (code(10)), UNIQUE KEY (feeling, at));`);
    const { tables } = await d.introspect();
    const table = (name: string) => tables.find((t) => t.name === name)!;

    const c = table('customers');
    expect(c.primaryKey).toEqual(['id']);
    expect(c.columns.map((x) => [x.name, x.nativeType.replace(/^((?:big|small|tiny|medium)?int)\(\d+\)/, '$1'), x.type?.kind, x.nullable, x.autoIncrement])).toEqual([
      ['id', 'bigint', 'int64', false, true],
      ['name', 'varchar(100)', 'string', false, false],
      ['region_id', 'int', 'int32', false, false],
      ['email', 'text', 'text', true, false],
      ['phone', 'varchar(30)', 'string', true, false],
      ['created_at', 'datetime', 'datetime', false, false],
    ]);
    expect(c.columns.find((x) => x.name === 'created_at')?.default).toMatch(/current_timestamp/i);
    expect(c.columns.find((x) => x.name === 'email')?.default).toBeNull();
    expect(c.foreignKeys).toEqual([{ columns: ['region_id'], refSchema: null, refTable: 'regions', refColumns: ['id'] }]);
    expect(table('products').columns.find((x) => x.name === 'price')?.type).toEqual({ kind: 'decimal', precision: 10, scale: 2 });
    expect(table('work_orders').columns[0]).toMatchObject({ name: 'id', type: { kind: 'string', maxLength: 36 }, autoIncrement: false });
    const lines = table('work_order_lines');
    expect(lines.primaryKey).toEqual(['work_order_id', 'line_no']);
    expect(lines.columns.find((x) => x.name === 'line_total')?.generated).toBe(true);
    expect(lines.columns.find((x) => x.name === 'quantity')?.generated).toBe(false);
    expect(lines.foreignKeys).toContainEqual({ columns: ['sku'], refSchema: null, refTable: 'products', refColumns: ['sku'] });
    expect(table('technicians').uniqueKeys).toEqual([['login']]);
    expect(table('technicians').columns.find((x) => x.name === 'active')?.type).toEqual({ kind: 'bool' });
    expect(table('audit_log').primaryKey).toEqual([]);

    const odd = table('odd');
    expect(odd.columns.map((x) => [x.name, x.type, x.autoIncrement])).toEqual([
      ['id', { kind: 'int64' }, true],
      ['feeling', { kind: 'text' }, false],
      ['data', expect.objectContaining({ kind: 'text' }), false],
      ['at', { kind: 'datetime' }, false],
      ['t', { kind: 'time' }, false],
      ['code', { kind: 'string', maxLength: 40 }, false],
      ['flag', { kind: 'bool' }, false],
      ['note', { kind: 'string', maxLength: 10 }, false],
    ]);
    expect(odd.columns.find((x) => x.name === 'note')?.default).toMatch(/^'?x'?$/);
    // A unique prefix is not a unique key of the column.
    expect(odd.uniqueKeys).toEqual([['feeling', 'at']]);
  });
});

describe.skipIf(!server)('mysql: filters', () => {
  it('accepts a working filter', async () => {
    const { d } = await open();
    expect(await d.checkFilter(customers, filter(['region_id = ', ' AND email IS NOT NULL'], [null]))).toBeNull();
    expect(await d.checkFilter(customers, filter(['region_id = 1 -- only the north'], []))).toBeNull();
    expect(await d.checkFilter(customers, filter(["name <> '?' AND id IN (SELECT customer_id FROM work_orders WHERE status = ", ')'], ['open']))).toBeNull();
  });

  it('reports what is wrong with a filter', async () => {
    const { d } = await open();
    expect(await d.checkFilter(customers, filter(['regoin_id = ', ''], [1]))).toMatch(/regoin_id/);
    expect(await d.checkFilter(customers, filter(['region_id = = 1']))).toMatch(/syntax/);
    expect(await d.checkFilter(customers, filter(['region_id = ?']))).toMatch(/placeholder/);
    expect(await d.checkFilter(customers, filter(['1); DELETE FROM customers; SELECT (1']))).not.toBeNull();
  });

  it('never lets a filter write', async () => {
    const { d, sql } = await open('CREATE TABLE counter (n INT); INSERT INTO counter VALUES (0);');
    for (const f of ['1); DELETE FROM customers; --', '1); DELETE FROM customers; #']) {
      expect(await d.checkFilter(customers, filter([f])), f).not.toBeNull();
      await expect(d.previewRows({ table: customers, columns: ['id'], orderBy: ['id'], filter: filter([f]), limit: 10 }), f).rejects.toMatchObject({ code: 'filter_invalid' });
    }
    expect(await sql.column('SELECT count(*) FROM customers')).toEqual([3]);
  });

  it('leaves out rows marked as deleted, not those without a value', async () => {
    const { d } = await open();
    const left = async (sql: string[], params: number[], without: { column: string; value: string | number | boolean }) => {
      const f = { sql, params, without };
      expect(await d.checkFilter(customers, f)).toBeNull();
      const preview = await d.previewRows({ table: customers, columns: ['id'], orderBy: ['id'], filter: f, limit: 10 });
      const rows = await d.snapshotRows({ table: customers, columns: ['id'], key: ['id'], after: null, filter: f, limit: 10 });
      expect(rows).toHaveLength(preview.matching);
      return preview.matching;
    };
    const all = await left(['1 = 1'], [], { column: 'id', value: 999 });
    expect(await left(['1 = 1'], [], { column: 'id', value: 1 })).toBe(all - 1);
    expect(await left(['region_id = ', ' -- north'], [1], { column: 'id', value: 1 })).toBe(1);
    expect(await left(['1 = 1'], [], { column: 'email', value: 'nobody@example.com' })).toBe(all); // also rows without an address
    expect(await left(['1 = 1'], [], { column: 'name', value: 'Hotel Sonnenhof' })).toBe(all - 1);
    expect(await d.checkFilter(customers, { sql: ['1 = 1'], params: [], without: { column: 'nope', value: 1 } })).not.toBeNull();
    // Yes/no columns.
    const technicians = (without?: { column: string; value: boolean }) =>
      d.previewRows({ table: { schema: null, name: 'technicians' }, columns: ['id'], orderBy: ['id'], filter: { sql: ['1 = 1'], params: [], without }, limit: 10 });
    const [active, inactive] = [await technicians({ column: 'active', value: false }), await technicians({ column: 'active', value: true })];
    expect(active.matching).toBeGreaterThan(0);
    expect(active.matching + inactive.matching).toBe(active.total);
  });

  it('previews the matching rows with bound values', async () => {
    const { d } = await open();
    const result = await d.previewRows({ table: customers, columns: ['id', 'name'], orderBy: ['id'], filter: filter(['region_id = ', ''], [1]), limit: 1 });
    expect(result).toEqual({ rows: [[1n, 'Bakery Miller']], matching: 2, total: 3 });
    const injected = await d.previewRows({ table: customers, columns: ['id'], orderBy: ['id'], filter: filter(['name = ', ''], ["x' OR '1'='1"]), limit: 10 });
    expect(injected).toEqual({ rows: [], matching: 0, total: 3 });
    const backslash = await d.previewRows({ table: customers, columns: ['id'], orderBy: ['id'], filter: filter(['name = ', ''], ["x\\' OR 1=1 -- "]), limit: 10 });
    expect(backslash.matching).toBe(0);
    expect((await d.previewRows({ table: customers, columns: ['id'], orderBy: ['id'], filter: filter(['region_id = ', ''], [null]), limit: 10 })).matching).toBe(0);
  });
});

describe.skipIf(!server)('mysql: admin queries (external user source)', () => {
  it('returns columns and rows, at most the limit', async () => {
    const { d } = await open();
    const all = await d.runQuery('SELECT login AS username, password_hash, region_id, active FROM technicians ORDER BY id;', 10);
    expect(all.columns).toEqual(['username', 'password_hash', 'region_id', 'active']);
    expect(all.rows.map((r) => [r[0], r[3]])).toEqual([
      ['anna', 1],
      ['ben', 1],
    ]);
    expect(all.truncated).toBe(false);
    expect(await d.runQuery('SELECT login FROM technicians ORDER BY id -- first', 1)).toEqual({ columns: ['login'], rows: [['anna']], truncated: true });
    expect((await d.runQuery('WITH t AS (SELECT login FROM technicians) SELECT * FROM t', 10)).rows).toHaveLength(2);
  });

  it('refuses anything that is not one read-only query', async () => {
    const { d, sql } = await open();
    for (const q of [
      'DELETE FROM technicians',
      'SELECT 1; DELETE FROM technicians',
      'UPDATE technicians SET active = false',
      'CREATE TABLE x (a int)',
      'SELECT nope FROM technicians',
      'SELECT login FROM technicians WHERE id = ?',
      'not sql at all',
    ]) {
      await expect(d.runQuery(q, 10), q).rejects.toMatchObject({ code: 'query_invalid' });
    }
    expect(await sql.column('SELECT count(*) FROM technicians')).toEqual([2]);
  });
});

describe.skipIf(!server)('mysql: reading for devices', () => {
  it('pages snapshots in key order, also by composite keys, with the values devices need', async () => {
    const { d } = await open('CREATE TABLE stamps (id INT PRIMARY KEY, at TIMESTAMP NULL, flag BIT(1), big BIGINT UNSIGNED, doc JSON); ' +
      `INSERT INTO stamps VALUES (1, '2026-12-15 10:00:00', b'1', 18446744073709551615, '{"a": 1}');`);
    const lines = { table: { schema: null, name: 'work_order_lines' }, columns: ['work_order_id', 'line_no', 'sku'], key: ['work_order_id', 'line_no'], filter: null, limit: 2 };
    const first = await d.snapshotRows({ ...lines, after: null });
    expect(first).toEqual([
      ['6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11', 1, 'FLT-100'],
      ['6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11', 2, 'SRV-HR'],
    ]);
    const second = await d.snapshotRows({ ...lines, after: [first[1]![0] as string, first[1]![1] as number] });
    expect(second.map((r) => r[2])).toEqual(['VLV-220']);
    expect(await d.snapshotRows({ table: customers, columns: ['id', 'name'], key: ['id'], after: [1n], filter: filter(['region_id = ', ''], [1]), limit: 10 })).toEqual([
      [2n, 'Garage Schmidt'],
    ]);
    // Values as the server's toWire wants them: text dates, decimals as text, bytes.
    const [order] = await d.snapshotRows({ table: { schema: null, name: 'work_orders' }, columns: ['scheduled_on', 'updated_at'], key: ['id'], after: null, filter: null, limit: 1 });
    expect(order).toEqual(['2026-12-16', expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/)]);
    const [product] = await d.snapshotRows({ table: { schema: null, name: 'products' }, columns: ['price', 'picture'], key: ['sku'], after: null, filter: null, limit: 1 });
    expect(product).toEqual(['24.90', null]);
    const [stamp] = await d.snapshotRows({ table: { schema: null, name: 'stamps' }, columns: ['at', 'flag', 'big', 'doc'], key: ['id'], after: null, filter: null, limit: 1 });
    expect(stamp).toEqual(['2026-12-15T10:00:00Z', 1, 18446744073709551615n, '{"a": 1}']);
  });
});
