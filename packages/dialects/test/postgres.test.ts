import { afterEach, describe, expect, it } from 'vitest';
import { createDialect, DialectError, type Dialect, type PostgresSettings } from '../src';
import { postgresLogicalType } from '../src/postgres/types';
import { createTestTarget, pgServer, type TestTarget } from './targets';

const server = pgServer();

let target: TestTarget | undefined;
let dialect: Dialect | undefined;
afterEach(async () => {
  await dialect?.close();
  dialect = undefined;
  await target?.close();
  target = undefined;
});

async function open(extraSql = '') {
  target = await createTestTarget({ type: 'postgres', extraSql });
  dialect = createDialect(target.settings);
  await dialect.connect();
  return { d: dialect, sql: target.sql, settings: target.settings as PostgresSettings };
}

const customers = { schema: 'public', name: 'customers' };
const filter = (sql: string[], params: (string | number | boolean | null)[] = []) => ({ sql, params });

describe('postgres: logical types', () => {
  it('maps the native types', () => {
    expect(postgresLogicalType('integer')).toEqual({ kind: 'int32' });
    expect(postgresLogicalType('smallint')).toEqual({ kind: 'int32' });
    expect(postgresLogicalType('bigint')).toEqual({ kind: 'int64' });
    expect(postgresLogicalType('numeric(10,2)')).toEqual({ kind: 'decimal', precision: 10, scale: 2 });
    expect(postgresLogicalType('numeric')).toEqual({ kind: 'decimal' });
    expect(postgresLogicalType('character varying(30)')).toEqual({ kind: 'string', maxLength: 30 });
    expect(postgresLogicalType('character varying')).toEqual({ kind: 'text' });
    expect(postgresLogicalType('character(2)')).toEqual({ kind: 'string', maxLength: 2 });
    expect(postgresLogicalType('timestamp(3) without time zone')).toEqual({ kind: 'datetime' });
    expect(postgresLogicalType('timestamp with time zone')).toEqual({ kind: 'datetime' });
    expect(postgresLogicalType('time(3) without time zone')).toEqual({ kind: 'time' });
    expect(postgresLogicalType('uuid')).toEqual({ kind: 'guid' });
    expect(postgresLogicalType('jsonb')).toEqual({ kind: 'text' });
    expect(postgresLogicalType('bytea')).toEqual({ kind: 'binary' });
    expect(postgresLogicalType('mood', 'e')).toEqual({ kind: 'text' });
    // Devices cannot hold these.
    expect(postgresLogicalType('integer[]')).toBeNull();
    expect(postgresLogicalType('interval')).toBeNull();
    expect(postgresLogicalType('time with time zone')).toBeNull();
    expect(postgresLogicalType('int4range', 'r')).toBeNull();
  });
});

describe.skipIf(!server)('postgres: connecting', () => {
  it('reports the version', async () => {
    const { d } = await open();
    expect((await d.ping()).version).toMatch(/^PostgreSQL \d+\.\d+/);
  });

  it('explains a wrong password, a missing database and an unreachable server', async () => {
    const { settings } = await open();
    const fails = async (s: Partial<PostgresSettings>) => {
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
    const url = `postgres://${settings.user}:${encodeURIComponent(settings.password)}@${settings.host}:${settings.port}/${settings.database}`;
    dialect = createDialect({ ...settings, url, host: 'ignored', password: '' });
    await dialect.connect();
    expect(dialect.target).toBe(`${settings.host}:${settings.port}/${settings.database}`);
    expect((await dialect.ping()).version).toMatch(/^PostgreSQL/);
  });
});

describe.skipIf(!server)('postgres: introspection', () => {
  it('lists the tables of every schema, without sync-link\'s own', async () => {
    const { d } = await open(`
      CREATE SCHEMA billing; CREATE TABLE billing.invoices (no integer PRIMARY KEY, customer_id bigint REFERENCES public.customers(id));
      CREATE SCHEMA sync_link; CREATE TABLE sync_link.anything (id int PRIMARY KEY); CREATE TABLE public._sl_old (id int PRIMARY KEY);`);
    const names = (await d.introspect()).tables.map((t) => `${t.schema}.${t.name}`);
    expect(names).toEqual([
      'billing.invoices',
      'public.audit_log',
      'public.customers',
      'public.products',
      'public.regions',
      'public.technicians',
      'public.work_order_lines',
      'public.work_orders',
    ]);
  });

  it('describes columns, keys and types', async () => {
    const { d } = await open(`
      CREATE SCHEMA billing; CREATE TABLE billing.invoices (no integer PRIMARY KEY, customer_id bigint REFERENCES public.customers(id));
      CREATE TYPE mood AS ENUM ('ok', 'bad'); CREATE DOMAIN short_code AS varchar(8);
      CREATE TABLE odd (id serial PRIMARY KEY, feeling mood, code short_code, tags text[], data jsonb, at timestamptz);`);
    const { tables } = await d.introspect();
    const table = (name: string) => tables.find((t) => t.name === name)!;

    const c = table('customers');
    expect(c.primaryKey).toEqual(['id']);
    expect(c.columns.map((x) => [x.name, x.nativeType, x.type?.kind, x.nullable, x.autoIncrement])).toEqual([
      ['id', 'bigint', 'int64', false, true],
      ['name', 'character varying(100)', 'string', false, false],
      ['region_id', 'integer', 'int32', false, false],
      ['email', 'text', 'text', true, false],
      ['phone', 'character varying(30)', 'string', true, false],
      ['created_at', 'timestamp(0) without time zone', 'datetime', false, false],
    ]);
    expect(c.columns.find((x) => x.name === 'created_at')?.default).toBe('LOCALTIMESTAMP(0)');
    expect(c.foreignKeys).toEqual([{ columns: ['region_id'], refSchema: 'public', refTable: 'regions', refColumns: ['id'] }]);
    expect(table('products').columns.find((x) => x.name === 'price')?.type).toEqual({ kind: 'decimal', precision: 10, scale: 2 });
    expect(table('work_orders').columns[0]).toMatchObject({ name: 'id', type: { kind: 'guid' }, autoIncrement: false });
    const lines = table('work_order_lines');
    expect(lines.primaryKey).toEqual(['work_order_id', 'line_no']);
    expect(lines.columns.find((x) => x.name === 'line_total')?.generated).toBe(true);
    expect(lines.foreignKeys).toContainEqual({ columns: ['sku'], refSchema: 'public', refTable: 'products', refColumns: ['sku'] });
    expect(table('technicians').uniqueKeys).toEqual([['login']]);
    expect(table('audit_log').primaryKey).toEqual([]);
    expect(table('invoices')).toMatchObject({ schema: 'billing', foreignKeys: [{ columns: ['customer_id'], refSchema: 'public', refTable: 'customers', refColumns: ['id'] }] });

    const odd = table('odd');
    expect(odd.columns.map((x) => [x.name, x.type, x.autoIncrement])).toEqual([
      ['id', { kind: 'int32' }, true],
      ['feeling', { kind: 'text' }, false],
      ['code', { kind: 'string', maxLength: 8 }, false],
      ['tags', null, false],
      ['data', { kind: 'text' }, false],
      ['at', { kind: 'datetime' }, false],
    ]);
  });
});

describe.skipIf(!server)('postgres: filters', () => {
  it('accepts a working filter', async () => {
    const { d } = await open();
    expect(await d.checkFilter(customers, filter(['region_id = ', ' AND email IS NOT NULL'], [null]))).toBeNull();
    expect(await d.checkFilter(customers, filter(['region_id = 1 -- only the north'], []))).toBeNull();
    expect(await d.checkFilter(customers, filter(['id IN (SELECT customer_id FROM work_orders WHERE status = ', ')'], ['open']))).toBeNull();
  });

  it('reports what is wrong with a filter', async () => {
    const { d } = await open();
    expect(await d.checkFilter(customers, filter(['regoin_id = ', ''], [1]))).toMatch(/regoin_id/);
    expect(await d.checkFilter(customers, filter(['region_id = = 1']))).toMatch(/syntax error/);
    expect(await d.checkFilter(customers, filter(['region_id = $1']))).toMatch(/placeholder/);
    expect(await d.checkFilter(customers, filter(['region_id = ?']))).not.toBeNull();
    expect(await d.checkFilter(customers, filter(['1); DELETE FROM customers; SELECT (1']))).not.toBeNull();
  });

  it('never lets a filter write', async () => {
    const { d, sql } = await open();
    for (const f of ['1); DELETE FROM customers; --', `(SELECT count(*) FROM (DELETE FROM customers RETURNING 1) x) > 0`]) {
      expect(await d.checkFilter(customers, filter([f])), f).not.toBeNull();
      await expect(d.previewRows({ table: customers, columns: ['id'], orderBy: ['id'], filter: filter([f]), limit: 10 }), f).rejects.toMatchObject({ code: 'filter_invalid' });
    }
    // Functions that write only fail when they run: every read with a filter is a read-only transaction.
    const writing = filter([`nextval('customers_id_seq') > 0`]);
    await expect(d.previewRows({ table: customers, columns: ['id'], orderBy: ['id'], filter: writing, limit: 10 })).rejects.toMatchObject({ code: 'filter_invalid' });
    await expect(d.snapshotRows({ table: customers, columns: ['id'], key: ['id'], after: null, filter: writing, limit: 10 })).rejects.toMatchObject({ code: 'filter_invalid' });
    expect(await sql.column('SELECT count(*) FROM customers')).toEqual([3]);
    expect(await sql.column(`SELECT last_value FROM customers_id_seq`)).toEqual([3]);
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

describe.skipIf(!server)('postgres: admin queries (external user source)', () => {
  it('returns columns and rows, at most the limit', async () => {
    const { d } = await open();
    const all = await d.runQuery('SELECT login AS username, password_hash, region_id, active FROM technicians ORDER BY id;', 10);
    expect(all.columns).toEqual(['username', 'password_hash', 'region_id', 'active']);
    expect(all.rows.map((r) => [r[0], r[3]])).toEqual([
      ['anna', true],
      ['ben', true],
    ]);
    expect(all.truncated).toBe(false);
    expect(await d.runQuery('SELECT login FROM technicians ORDER BY id -- first', 1)).toEqual({ columns: ['login'], rows: [['anna']], truncated: true });
  });

  it('refuses anything that is not one read-only query', async () => {
    const { d, sql } = await open();
    for (const q of [
      'DELETE FROM technicians',
      'SELECT 1; DELETE FROM technicians',
      'UPDATE technicians SET active = false RETURNING login',
      'WITH x AS (DELETE FROM technicians RETURNING login) SELECT * FROM x',
      'CREATE TABLE x (a int)',
      'SELECT nope FROM technicians',
      'SELECT login FROM technicians WHERE id = $1',
      'not sql at all',
    ]) {
      await expect(d.runQuery(q, 10), q).rejects.toMatchObject({ code: 'query_invalid' });
    }
    expect(await sql.column('SELECT count(*) FROM technicians')).toEqual([2]);
  });
});

describe.skipIf(!server)('postgres: reading for devices', () => {
  it('pages snapshots in key order, also by composite keys, with the values devices need', async () => {
    const { d } = await open();
    const lines = { table: { schema: 'public', name: 'work_order_lines' }, columns: ['work_order_id', 'line_no', 'sku'], key: ['work_order_id', 'line_no'], filter: null, limit: 2 };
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
    const [order] = await d.snapshotRows({ table: { schema: 'public', name: 'work_orders' }, columns: ['scheduled_on', 'updated_at'], key: ['id'], after: null, filter: null, limit: 1 });
    expect(order).toEqual(['2026-12-16', expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/)]);
    const [product] = await d.snapshotRows({ table: { schema: 'public', name: 'products' }, columns: ['price', 'picture'], key: ['sku'], after: null, filter: null, limit: 1 });
    expect(product).toEqual(['24.90', null]);
  });
});
