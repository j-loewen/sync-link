import { afterEach, describe, expect, it } from 'vitest';
import { createDialect, DialectError, type Dialect, type MssqlSettings } from '../src';
import { checkEnclosed, scan } from '../src/mssql/sql';
import { mssqlDeclaration, mssqlLogicalType } from '../src/mssql/types';
import { mssqlDatetime } from '../src/mssql/write';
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

async function open(extraSql = '') {
  target = await createTestTarget({ type: 'mssql', extraSql });
  dialect = createDialect(target.settings);
  await dialect.connect();
  return { d: dialect, sql: target.sql, settings: target.settings as MssqlSettings };
}

const customers = { schema: null, name: 'customers' };
const filter = (sql: string[], params: (string | number | boolean | null)[] = []) => ({ sql, params });

describe('mssql: logical types and values', () => {
  it('maps the native types', () => {
    expect(mssqlLogicalType('int')).toEqual({ kind: 'int32' });
    expect(mssqlLogicalType('tinyint')).toEqual({ kind: 'int32' });
    expect(mssqlLogicalType('bigint')).toEqual({ kind: 'int64' });
    expect(mssqlLogicalType('bit')).toEqual({ kind: 'bool' });
    expect(mssqlLogicalType('decimal(10,2)')).toEqual({ kind: 'decimal', precision: 10, scale: 2 });
    expect(mssqlLogicalType('money')).toEqual({ kind: 'decimal', precision: 19, scale: 4 });
    expect(mssqlLogicalType('float')).toEqual({ kind: 'float' });
    expect(mssqlLogicalType('real')).toEqual({ kind: 'float' });
    expect(mssqlLogicalType('nvarchar(30)')).toEqual({ kind: 'string', maxLength: 30 });
    expect(mssqlLogicalType('char(10)')).toEqual({ kind: 'string', maxLength: 10 });
    expect(mssqlLogicalType('nvarchar(max)')).toEqual({ kind: 'text' });
    expect(mssqlLogicalType('ntext')).toEqual({ kind: 'text' });
    expect(mssqlLogicalType('xml')).toEqual({ kind: 'text' });
    expect(mssqlLogicalType('datetime2(0)')).toEqual({ kind: 'datetime' });
    expect(mssqlLogicalType('datetimeoffset(7)')).toEqual({ kind: 'datetime' });
    expect(mssqlLogicalType('smalldatetime')).toEqual({ kind: 'datetime' });
    expect(mssqlLogicalType('date')).toEqual({ kind: 'date' });
    expect(mssqlLogicalType('uniqueidentifier')).toEqual({ kind: 'guid' });
    expect(mssqlLogicalType('varbinary(max)')).toEqual({ kind: 'binary' });
    expect(mssqlLogicalType('timestamp')).toEqual({ kind: 'binary' });
    // Devices cannot hold these.
    expect(mssqlLogicalType('time(7)')).toEqual({ kind: 'time' });
    expect(mssqlLogicalType('sql_variant')).toBeNull();
    expect(mssqlLogicalType('geography')).toBeNull();
    expect(mssqlLogicalType('hierarchyid')).toBeNull();
  });

  it('writes types as SQL Server does', () => {
    expect(mssqlDeclaration({ type: 'nvarchar', maxLength: 100, precision: 0, scale: 0 })).toBe('nvarchar(50)');
    expect(mssqlDeclaration({ type: 'varchar', maxLength: -1, precision: 0, scale: 0 })).toBe('varchar(max)');
    expect(mssqlDeclaration({ type: 'decimal', maxLength: 9, precision: 10, scale: 2 })).toBe('decimal(10,2)');
    expect(mssqlDeclaration({ type: 'datetime2', maxLength: 6, precision: 19, scale: 0 })).toBe('datetime2(0)');
    expect(mssqlDeclaration({ type: 'float', maxLength: 4, precision: 24, scale: 0 })).toBe('real');
  });

  it('writes datetimes the way every column type and date format takes them (UTC, no zone)', () => {
    expect(mssqlDatetime('2026-12-15T10:00:00')).toBe('2026-12-15T10:00:00');
    expect(mssqlDatetime('2026-12-15 10:00:00')).toBe('2026-12-15T10:00:00');
    expect(mssqlDatetime('2026-12-15T10:00:00.123Z')).toBe('2026-12-15T10:00:00.123');
    expect(mssqlDatetime('2026-12-15T12:30:00+02:00')).toBe('2026-12-15T10:30:00.000');
    expect(mssqlDatetime('not a date')).toBe('not a date');
  });

  it('keeps filters and queries inside their parentheses', () => {
    expect(scan("a = ')' AND [b)] = 1 AND \"c(\" = 2 -- )\n")).toMatchObject({ lowest: 0, depth: 0, semicolon: false, variable: false });
    expect(scan('a = 1 /* nested /* ) */ ; */ AND b = @@SPID')).toMatchObject({ depth: 0, semicolon: false, variable: false });
    expect(scan('a = @p1').variable).toBe(true);
    expect(() => checkEnclosed('1=1) DELETE FROM customers WHERE (1=1', 'filter_invalid', 'filter')).toThrow(/parentheses/);
    expect(() => checkEnclosed("name = 'x", 'filter_invalid', 'filter')).toThrow(/unterminated/);
    expect(() => checkEnclosed('a = 1; DROP TABLE x', 'query_invalid', 'query')).toThrow(/;/);
  });
});

describe.skipIf(!server)('mssql: connecting', () => {
  it('reports the version', async () => {
    const { d } = await open();
    expect((await d.ping()).version).toMatch(/^(SQL Server|Azure SQL) /);
  });

  it('explains a wrong password, a missing database and an unreachable server', async () => {
    const { settings } = await open();
    const fails = async (s: Partial<MssqlSettings>) => {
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

  it('takes the connection from DB_URL or a connection string, and never shows the password', async () => {
    const { settings } = await open();
    const url = `mssql://${settings.user}:${encodeURIComponent(settings.password)}@${settings.host}:${settings.port}/${settings.database}`;
    dialect = createDialect({ ...settings, url, host: 'ignored', password: '' });
    await dialect.connect();
    expect(dialect.target).toBe(`${settings.host}:${settings.port}/${settings.database}`);
    expect((await dialect.ping()).version).toMatch(/^SQL Server/);
    await dialect.close();
    const ado = `Server=${settings.host},${settings.port};Database=${settings.database};User Id=${settings.user};Password=${settings.password};Encrypt=false`;
    dialect = createDialect({ ...settings, url: ado, host: 'ignored', password: '' });
    await dialect.connect();
    expect(dialect.target).toBe(`${settings.host}:${settings.port}/${settings.database}`);
    expect(dialect.target).not.toContain(settings.password);
  });
});

describe.skipIf(!server)('mssql: introspection', () => {
  it("lists the tables of every schema, without sync-link's own", async () => {
    const { d } = await open(`
      CREATE TABLE _sl_old (id int PRIMARY KEY);
      EXEC ('CREATE SCHEMA sales');
      CREATE TABLE sales.leads (id int PRIMARY KEY, customer_id bigint REFERENCES dbo.customers(id));
      EXEC ('CREATE SCHEMA sync_link');
      CREATE TABLE sync_link.mine (id int PRIMARY KEY);
      EXEC ('CREATE VIEW open_orders AS SELECT * FROM work_orders');`);
    const { tables } = await d.introspect();
    expect(tables.map((t) => `${t.schema}.${t.name}`)).toEqual([
      'dbo.audit_log',
      'dbo.customers',
      'dbo.products',
      'dbo.regions',
      'dbo.technicians',
      'dbo.work_order_lines',
      'dbo.work_orders',
      'sales.leads',
    ]);
    expect(tables.find((t) => t.name === 'leads')?.foreignKeys).toEqual([{ columns: ['customer_id'], refSchema: 'dbo', refTable: 'customers', refColumns: ['id'] }]);
  });

  it('describes columns, keys and types', async () => {
    const { d } = await open(`
      CREATE TABLE odd (id int IDENTITY PRIMARY KEY, t time, code varchar(40), price money, at datetimeoffset, v rowversion,
        note nvarchar(10) NOT NULL DEFAULT N'x', flag bit DEFAULT ((0)), doc xml, place geography,
        CONSTRAINT odd_pair UNIQUE (note, flag));
      CREATE UNIQUE INDEX odd_code ON odd (code) WHERE code IS NOT NULL;`);
    const { tables } = await d.introspect();
    const table = (name: string) => tables.find((t) => t.name === name)!;

    const c = table('customers');
    expect(c.primaryKey).toEqual(['id']);
    expect(c.columns.map((x) => [x.name, x.nativeType, x.type?.kind, x.nullable, x.autoIncrement])).toEqual([
      ['id', 'bigint', 'int64', false, true],
      ['name', 'nvarchar(100)', 'string', false, false],
      ['region_id', 'int', 'int32', false, false],
      ['email', 'nvarchar(max)', 'text', true, false],
      ['phone', 'nvarchar(30)', 'string', true, false],
      ['created_at', 'datetime2(0)', 'datetime', false, false],
    ]);
    expect(c.columns.find((x) => x.name === 'created_at')?.default).toMatch(/^sysdatetime\(\)$/i);
    expect(c.columns.find((x) => x.name === 'email')?.default).toBeNull();
    expect(c.foreignKeys).toEqual([{ columns: ['region_id'], refSchema: 'dbo', refTable: 'regions', refColumns: ['id'] }]);
    expect(table('products').columns.find((x) => x.name === 'price')?.type).toEqual({ kind: 'decimal', precision: 10, scale: 2 });
    expect(table('work_orders').columns[0]).toMatchObject({ name: 'id', type: { kind: 'guid' }, autoIncrement: false });
    const lines = table('work_order_lines');
    expect(lines.primaryKey).toEqual(['work_order_id', 'line_no']);
    expect(lines.columns.find((x) => x.name === 'line_total')?.generated).toBe(true);
    expect(lines.columns.find((x) => x.name === 'quantity')).toMatchObject({ generated: false, type: { kind: 'float' }, nativeType: 'real' });
    expect(lines.foreignKeys).toContainEqual({ columns: ['sku'], refSchema: 'dbo', refTable: 'products', refColumns: ['sku'] });
    expect(table('technicians').uniqueKeys).toEqual([['login']]);
    expect(table('technicians').columns.find((x) => x.name === 'active')).toMatchObject({ type: { kind: 'bool' }, default: '1' });
    expect(table('audit_log').primaryKey).toEqual([]);

    const odd = table('odd');
    expect(odd.columns.map((x) => [x.name, x.type, x.autoIncrement, x.generated])).toEqual([
      ['id', { kind: 'int32' }, true, false],
      ['t', { kind: 'time' }, false, false],
      ['code', { kind: 'string', maxLength: 40 }, false, false],
      ['price', { kind: 'decimal', precision: 19, scale: 4 }, false, false],
      ['at', { kind: 'datetime' }, false, false],
      ['v', { kind: 'binary' }, false, true],
      ['note', { kind: 'string', maxLength: 10 }, false, false],
      ['flag', { kind: 'bool' }, false, false],
      ['doc', { kind: 'text' }, false, false],
      ['place', null, false, false],
    ]);
    expect(odd.columns.find((x) => x.name === 'note')?.default).toBe("N'x'");
    expect(odd.columns.find((x) => x.name === 'flag')?.default).toBe('0');
    // A filtered unique index is not a unique key of the column.
    expect(odd.uniqueKeys).toEqual([['note', 'flag']]);
  });
});

describe.skipIf(!server)('mssql: filters', () => {
  it('accepts a working filter', async () => {
    const { d } = await open();
    expect(await d.checkFilter(customers, filter(['region_id = ', ' AND email IS NOT NULL'], [null]))).toBeNull();
    expect(await d.checkFilter(customers, filter(['region_id = 1 -- only the north'], []))).toBeNull();
    expect(await d.checkFilter(customers, filter(["name <> '?' AND id IN (SELECT customer_id FROM work_orders WHERE status = ", ')'], ['open']))).toBeNull();
  });

  it('reports what is wrong with a filter', async () => {
    const { d } = await open();
    expect(await d.checkFilter(customers, filter(['regoin_id = ', ''], [1]))).toMatch(/regoin_id/);
    expect(await d.checkFilter(customers, filter(['region_id = = 1']))).toMatch(/syntax/i);
    expect(await d.checkFilter(customers, filter(['region_id = @p1']))).toMatch(/@variable/);
    expect(await d.checkFilter(customers, filter(['1) DELETE FROM customers SELECT (1']))).toMatch(/parentheses/);
  });

  it('never lets a filter write', async () => {
    const { d, sql } = await open();
    for (const f of ['1=1) DELETE FROM customers WHERE (1=1', '1=1; DELETE FROM customers', "1=1 /* ) DELETE FROM customers --", '1=1)) DELETE FROM customers --']) {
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
    expect((await d.previewRows({ table: customers, columns: ['id'], orderBy: ['id'], filter: filter(['region_id = ', ''], [null]), limit: 10 })).matching).toBe(0);
  });
});

describe.skipIf(!server)('mssql: admin queries (external user source)', () => {
  it('returns columns and rows, at most the limit', async () => {
    const { d } = await open();
    const all = await d.runQuery('SELECT login AS username, password_hash, region_id, active FROM technicians;', 10);
    expect(all.columns).toEqual(['username', 'password_hash', 'region_id', 'active']);
    expect(all.rows.map((r) => [r[0], r[3]]).sort()).toEqual([
      ['anna', true],
      ['ben', true],
    ]);
    expect(all.truncated).toBe(false);
    expect(await d.runQuery("SELECT login FROM technicians WHERE login = 'anna' -- first", 1)).toEqual({ columns: ['login'], rows: [['anna']], truncated: false });
    expect((await d.runQuery('SELECT login FROM technicians', 1)).truncated).toBe(true);
  });

  it('refuses anything that is not one read-only query', async () => {
    const { d, sql } = await open();
    for (const q of [
      'DELETE FROM technicians',
      'SELECT 1 AS x; DELETE FROM technicians',
      'SELECT 1 AS x) AS a DELETE FROM technicians SELECT * FROM (SELECT 1 AS x',
      'UPDATE technicians SET active = 0',
      'CREATE TABLE x (a int)',
      'EXEC sp_who',
      'SELECT nope FROM technicians',
      'SELECT login FROM technicians WHERE id = @p1',
      'SELECT login FROM technicians ORDER BY id',
      'not sql at all',
    ]) {
      await expect(d.runQuery(q, 10), q).rejects.toMatchObject({ code: 'query_invalid' });
    }
    expect(await sql.column('SELECT count(*) FROM technicians')).toEqual([2]);
  });
});

describe.skipIf(!server)('mssql: reading for devices', () => {
  it('pages snapshots in key order, also by composite keys, with the values devices need', async () => {
    const { d } = await open(
      'CREATE TABLE stamps (id int PRIMARY KEY, at datetimeoffset(3), local datetime2(3), legacy datetime, flag bit, big bigint, price money, doc xml); ' +
        `INSERT INTO stamps VALUES (1, '2026-12-15T12:00:00.250+02:00', '2026-12-15T10:00:00.5', '2026-12-15T10:00:00', 1, 9007199254740993, 12.5, '<a>1</a>');`,
    );
    const lines = { table: { schema: null, name: 'work_order_lines' }, columns: ['work_order_id', 'line_no', 'sku'], key: ['work_order_id', 'line_no'], filter: null, limit: 2 };
    const first = await d.snapshotRows({ ...lines, after: null });
    expect(first).toEqual([
      ['6F1C2A7E-3B0D-4C47-9A51-0D6F7B2E9C11', 1, 'FLT-100'],
      ['6F1C2A7E-3B0D-4C47-9A51-0D6F7B2E9C11', 2, 'SRV-HR'],
    ]);
    // The key as a device sends it back (lower-case guid).
    const second = await d.snapshotRows({ ...lines, after: [(first[1]![0] as string).toLowerCase(), first[1]![1] as number] });
    expect(second.map((r) => r[2])).toEqual(['VLV-220']);
    expect(await d.snapshotRows({ table: customers, columns: ['id', 'name'], key: ['id'], after: [1n], filter: filter(['region_id = ', ''], [1]), limit: 10 })).toEqual([
      [2n, 'Garage Schmidt'],
    ]);
    // Values as the server's toWire wants them: text dates, exact decimals as text, bytes.
    const [order] = await d.snapshotRows({ table: { schema: null, name: 'work_orders' }, columns: ['scheduled_on', 'updated_at'], key: ['id'], after: null, filter: null, limit: 1 });
    expect(order).toEqual(['2026-12-16', expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/)]);
    const [product] = await d.snapshotRows({ table: { schema: null, name: 'products' }, columns: ['price', 'picture'], key: ['sku'], after: null, filter: null, limit: 1 });
    expect(product).toEqual(['24.90', null]);
    const [stamp] = await d.snapshotRows({ table: { schema: null, name: 'stamps' }, columns: ['at', 'local', 'legacy', 'flag', 'big', 'price', 'doc'], key: ['id'], after: null, filter: null, limit: 1 });
    expect(stamp).toEqual(['2026-12-15T10:00:00.250Z', '2026-12-15T10:00:00.500', '2026-12-15T10:00:00', true, 9007199254740993n, '12.5000', '<a>1</a>']);
  });

  it('pages text keys in the order of their collation (varchar and SQL collations too)', async () => {
    const { d } = await open(
      'CREATE TABLE codes (code varchar(20) COLLATE SQL_Latin1_General_CP1_CI_AS PRIMARY KEY); ' +
        "INSERT INTO codes VALUES ('a-c'), ('ab'), ('a c'), ('ac'), ('b'), ('A-B'), ('a_b');",
    );
    const all = (await d.snapshotRows({ table: { schema: null, name: 'codes' }, columns: ['code'], key: ['code'], after: null, filter: null, limit: 100 })).map((r) => r[0]);
    const paged: unknown[] = [];
    let after: string | null = null;
    for (;;) {
      const page = await d.snapshotRows({ table: { schema: null, name: 'codes' }, columns: ['code'], key: ['code'], after: after === null ? null : [after], filter: null, limit: 2 });
      if (page.length === 0) break;
      paged.push(...page.map((r) => r[0]));
      after = page.at(-1)![0] as string;
    }
    expect(paged).toEqual(all);
    expect(paged).toHaveLength(7);
  });
});
