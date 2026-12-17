import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDialect, DialectError, type Dialect } from '../src';

const SAMPLE = fs.readFileSync(path.resolve(__dirname, '../../../samples/sample.sql'), 'utf8');

let dir: string;
let dialect: Dialect | undefined;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-link-sqlite-'));
});
afterEach(async () => {
  await dialect?.close();
  dialect = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

function sampleDb(extraSql = ''): string {
  const file = path.join(dir, 'sample.db');
  const db = new Database(file);
  db.exec(SAMPLE + extraSql);
  db.close();
  return file;
}

async function open(file: string) {
  dialect = createDialect({ type: 'sqlite', file });
  await dialect.connect();
  return dialect;
}

describe('sqlite: connecting', () => {
  it('reports the version', async () => {
    const d = await open(sampleDb());
    expect((await d.ping()).version).toMatch(/^SQLite 3\.\d+/);
  });

  it('never creates a missing database file', async () => {
    const file = path.join(dir, 'missing.db');
    dialect = createDialect({ type: 'sqlite', file });
    await expect(dialect.connect()).rejects.toMatchObject({ code: 'db_not_found' });
    expect(fs.existsSync(file)).toBe(false);
  });

  it('explains a file that is not a database', async () => {
    const file = path.join(dir, 'notes.txt');
    fs.writeFileSync(file, 'this is not a database, just some text that is long enough to have a header'.repeat(10));
    dialect = createDialect({ type: 'sqlite', file });
    const err = await dialect.connect().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DialectError);
    expect(err).toMatchObject({ code: 'db_invalid' });
  });

  it('leaves the journal mode alone (it belongs to the database owner)', async () => {
    const file = sampleDb();
    const d = await open(file);
    await d.introspect();
    await d.close();
    const db = new Database(file);
    expect(db.pragma('journal_mode', { simple: true })).toBe('delete');
    db.close();
  });
});

describe('sqlite: introspection', () => {
  it('lists the tables, without sqlite_ and _sl_ tables', async () => {
    const d = await open(sampleDb('CREATE TABLE _sl_version (v INTEGER); CREATE TABLE t_autoinc (id INTEGER PRIMARY KEY AUTOINCREMENT);'));
    const names = (await d.introspect()).tables.map((t) => t.name);
    expect(names).toEqual(['audit_log', 'customers', 'products', 'regions', 't_autoinc', 'technicians', 'work_order_lines', 'work_orders']);
  });

  it('describes columns, keys and types', async () => {
    const { tables } = await (await open(sampleDb())).introspect();
    const table = (name: string) => tables.find((t) => t.name === name)!;

    const customers = table('customers');
    expect(customers.primaryKey).toEqual(['id']);
    expect(customers.columns.map((c) => [c.name, c.type?.kind, c.nullable, c.autoIncrement])).toEqual([
      ['id', 'int64', false, true],
      ['name', 'string', false, false],
      ['region_id', 'int32', false, false],
      ['email', 'text', true, false],
      ['phone', 'string', true, false],
      ['created_at', 'datetime', false, false],
    ]);
    expect(customers.columns.find((c) => c.name === 'created_at')?.default).toBe('CURRENT_TIMESTAMP');
    expect(customers.foreignKeys).toEqual([{ columns: ['region_id'], refSchema: null, refTable: 'regions', refColumns: ['id'] }]);

    const products = table('products');
    expect(products.columns.find((c) => c.name === 'price')?.type).toEqual({ kind: 'decimal', precision: 10, scale: 2 });
    expect(products.columns.find((c) => c.name === 'sku')).toMatchObject({ type: { kind: 'string', maxLength: 20 }, autoIncrement: false });

    const lines = table('work_order_lines');
    expect(lines.primaryKey).toEqual(['work_order_id', 'line_no']);
    expect(lines.columns.find((c) => c.name === 'line_total')?.generated).toBe(true);
    // "REFERENCES products" without columns means the parent's primary key.
    expect(lines.foreignKeys).toContainEqual({ columns: ['sku'], refSchema: null, refTable: 'products', refColumns: ['sku'] });

    expect(table('work_orders').columns[0]).toMatchObject({ name: 'id', type: { kind: 'guid' }, autoIncrement: false });
    expect(table('technicians').uniqueKeys).toEqual([['login']]);
    expect(table('audit_log').primaryKey).toEqual([]);
  });

  it('marks columns without a declared type as unsupported', async () => {
    const { tables } = await (await open(sampleDb('CREATE TABLE anything (id INTEGER PRIMARY KEY, value);'))).introspect();
    expect(tables.find((t) => t.name === 'anything')?.columns[1]).toMatchObject({ name: 'value', nativeType: '', type: null });
  });

  it('does not treat the key of a WITHOUT ROWID table as auto-increment', async () => {
    const { tables } = await (await open(sampleDb('CREATE TABLE kv (id INTEGER PRIMARY KEY, v TEXT) WITHOUT ROWID;'))).introspect();
    expect(tables.find((t) => t.name === 'kv')?.columns[0]?.autoIncrement).toBe(false);
  });
});

describe('sqlite: filters', () => {
  const customers = { schema: null, name: 'customers' };
  const filter = (sql: string[], params: (string | number | boolean | null)[] = []) => ({ sql, params });

  it('accepts a working filter', async () => {
    const d = await open(sampleDb());
    expect(await d.checkFilter(customers, filter(['region_id = ', ' AND email IS NOT NULL'], [null]))).toBeNull();
    // A trailing comment does not swallow the closing parenthesis.
    expect(await d.checkFilter(customers, filter(['region_id = 1 -- only the north'], []))).toBeNull();
  });

  it('reports what is wrong with a filter', async () => {
    const d = await open(sampleDb());
    expect(await d.checkFilter(customers, filter(['regoin_id = ', ''], [1]))).toMatch(/no such column: regoin_id/);
    expect(await d.checkFilter(customers, filter(['region_id = = 1']))).toMatch(/syntax error/);
    // Placeholders written by hand do not get values.
    expect(await d.checkFilter(customers, filter(['region_id = ?']))).toMatch(/parameter/i);
    expect(await d.checkFilter(customers, filter(['1); DELETE FROM customers; SELECT (1']))).not.toBeNull();
  });

  it('never lets a filter write', async () => {
    const file = sampleDb();
    const d = await open(file);
    expect(await d.checkFilter(customers, filter(['1); DELETE FROM customers; --']))).not.toBeNull();
    await expect(d.previewRows({ table: customers, columns: ['id'], orderBy: ['id'], filter: filter(['1); DELETE FROM customers; --']), limit: 10 })).rejects.toMatchObject({
      code: 'filter_invalid',
    });
    expect((await d.previewRows({ table: customers, columns: ['id'], orderBy: ['id'], filter: null, limit: 10 })).total).toBe(3);
  });

  it('leaves out rows marked as deleted, not those without a value', async () => {
    const d = await open(sampleDb());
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
    const d = await open(sampleDb());
    const result = await d.previewRows({ table: customers, columns: ['id', 'name'], orderBy: ['id'], filter: filter(['region_id = ', ''], [1]), limit: 1 });
    expect(result).toEqual({ rows: [[1, 'Bakery Miller']], matching: 2, total: 3 });
    // A value is a value, not SQL.
    const injected = await d.previewRows({ table: customers, columns: ['id'], orderBy: ['id'], filter: filter(['name = ', ''], ["x' OR '1'='1"]), limit: 10 });
    expect(injected).toEqual({ rows: [], matching: 0, total: 3 });
    // Booleans become 1/0; null matches nothing.
    expect((await d.previewRows({ table: customers, columns: ['id'], orderBy: ['id'], filter: filter(['region_id = ', ''], [true]), limit: 10 })).matching).toBe(2);
    expect((await d.previewRows({ table: customers, columns: ['id'], orderBy: ['id'], filter: filter(['region_id = ', ''], [null]), limit: 10 })).matching).toBe(0);
  });
});

describe('sqlite: admin queries (external user source)', () => {
  it('returns columns and rows, at most the limit', async () => {
    const d = await open(sampleDb());
    const all = await d.runQuery('SELECT login AS username, password_hash, region_id FROM technicians ORDER BY id', 10);
    expect(all.columns).toEqual(['username', 'password_hash', 'region_id']);
    expect(all.rows.map((r) => r[0])).toEqual(['anna', 'ben']);
    expect(all.truncated).toBe(false);
    const one = await d.runQuery('SELECT login FROM technicians ORDER BY id', 1);
    expect(one).toEqual({ columns: ['login'], rows: [['anna']], truncated: true });
  });

  it('refuses anything that is not one read-only query', async () => {
    const file = sampleDb();
    const d = await open(file);
    for (const sql of [
      'DELETE FROM technicians',
      'SELECT 1; DELETE FROM technicians',
      'UPDATE technicians SET active = 0 RETURNING login',
      'CREATE TABLE x (a)',
      'SELECT nope FROM technicians',
      'SELECT login FROM technicians WHERE id = ?',
      'not sql at all',
    ]) {
      await expect(d.runQuery(sql, 10), sql).rejects.toMatchObject({ code: 'query_invalid' });
    }
    const db = new Database(file);
    expect(db.prepare('SELECT count(*) FROM technicians').pluck().get()).toBe(2);
    db.close();
  });
});
