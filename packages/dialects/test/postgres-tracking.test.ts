import { afterEach, describe, expect, it } from 'vitest';
import { createDialect, DialectError, type Dialect } from '../src';
import { createTestTarget, PG_META_SCHEMA, pgServer, type TestSql, type TestTarget } from './targets';

const server = pgServer();

let target: TestTarget | undefined;
let dialect: Dialect | undefined;
const roles: string[] = [];
afterEach(async () => {
  await dialect?.close();
  dialect = undefined;
  const sql = target?.sql;
  if (sql) for (const role of roles.splice(0)) await sql.exec(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`);
  await target?.close();
  target = undefined;
});

/** The sample database, tracked by sync-link; `app` writes as an application role without any rights on sync-link's schema. */
async function setUp(extraSql = '') {
  target = await createTestTarget({ type: 'postgres', extraSql });
  dialect = createDialect(target.settings);
  await dialect.connect();
  const role = `sl_app_${Math.random().toString(36).slice(2, 10)}`;
  roles.push(role);
  await target.sql.exec(
    `CREATE ROLE "${role}" NOLOGIN; GRANT USAGE ON SCHEMA public TO "${role}"; ` +
      `GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public TO "${role}"; GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO "${role}";`,
  );
  const app = await target.connect();
  await app.exec(`SET ROLE "${role}"`);
  return { d: dialect, app, sql: target.sql };
}

const t = (name: string, schema = 'public') => ({ schema, name });
const customers = t('customers');

interface TrackRow {
  _sl_version: number | null;
  _sl_deleted: boolean;
  _sl_origin: string | null;
  [key: string]: unknown;
}
const track = (sql: TestSql, key: string) => sql.all<TrackRow>(`SELECT * FROM ${sql.meta(`_sl_track_${key}`)} ORDER BY "_sl_version" NULLS LAST`);
const objects = async (sql: TestSql) =>
  (
    await sql.all<{ o: string }>(
      `SELECT c.relkind::text || ':' || c.relname AS o FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ? AND c.relkind IN ('r', 'S', 'i')
       UNION ALL SELECT 'f:' || p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = ?
       UNION ALL SELECT 't:' || tg.tgrelid::regclass::text || '.' || tg.tgname FROM pg_trigger tg WHERE tg.tgname LIKE '\\_sl\\_%' ORDER BY 1`,
      PG_META_SCHEMA,
      PG_META_SCHEMA,
    )
  ).map((r) => r.o);

describe.skipIf(!server)('postgres tracking: installing', () => {
  it('is not installed in a fresh database', async () => {
    const { d } = await setUp();
    expect(await d.trackingStatus()).toEqual({ installed: false, installationId: null, version: null, objectsVersion: null, prunedVersion: 0, problem: null, tables: [] });
  });

  it('creates its schema and objects and reports the table', async () => {
    const { d, sql } = await setUp();
    await d.installTracking(customers);
    expect(await objects(sql)).toEqual([
      'S:_sl_version_seq',
      'f:_sl_fn_customers',
      'i:_sl_batches_pkey',
      'i:_sl_keys_pkey',
      'i:_sl_meta_pkey',
      'i:_sl_state_pkey',
      'i:_sl_tables_pkey',
      'i:_sl_tables_track_key_key',
      'i:_sl_track_customers_pkey',
      'i:_sl_track_customers_version',
      'r:_sl_batches',
      'r:_sl_keys',
      'r:_sl_meta',
      'r:_sl_state',
      'r:_sl_tables',
      'r:_sl_track_customers',
      't:customers._sl_changes',
      't:customers._sl_truncate',
    ]);
    const status = await d.trackingStatus();
    expect(status).toMatchObject({ installed: true, version: 1, objectsVersion: 1, problem: null });
    expect(status.installationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(status.tables).toEqual([
      { schema: 'public', name: 'customers', state: 'ok', keyColumns: ['id'], sinceVersion: 1, installedAt: expect.any(String), lastChangeAt: null, deletedRows: 0 },
    ]);
    expect((await d.introspect()).tables.map((x) => x.name)).not.toContain('_sl_state');
  });

  it('refuses tables it cannot track', async () => {
    const { d } = await setUp();
    await expect(d.installTracking(t('audit_log'))).rejects.toMatchObject({ code: 'no_primary_key' });
    await expect(d.installTracking(t('nope'))).rejects.toMatchObject({ code: 'table_missing' });
    await expect(d.installTracking(t('_sl_state', PG_META_SCHEMA))).rejects.toBeInstanceOf(DialectError);
  });

  it('tracks tables of other schemas and odd names, keeping their objects apart', async () => {
    const { d, sql } = await setUp(`CREATE SCHEMA billing; CREATE TABLE billing.customers (no int PRIMARY KEY, v int); CREATE TABLE "odd ""name"" table" (code text PRIMARY KEY);`);
    await d.installTracking(customers);
    await d.installTracking(t('customers', 'billing'));
    await d.installTracking(t('odd "name" table'));
    await sql.run(`INSERT INTO billing.customers VALUES (1, 1)`);
    await sql.run(`INSERT INTO "odd ""name"" table" VALUES ('a')`);
    expect((await track(sql, 'customers_2')).map((r) => r.no)).toEqual([1]);
    expect((await track(sql, 'odd__name__table')).map((r) => r.code)).toEqual(['a']);
    expect(await track(sql, 'customers')).toEqual([]);
    expect((await d.trackingStatus()).tables.map((x) => [x.schema, x.name, x.state])).toEqual([
      ['billing', 'customers', 'ok'],
      ['public', 'customers', 'ok'],
      ['public', 'odd "name" table', 'ok'],
    ]);
  });
});

describe.skipIf(!server)('postgres tracking: recording changes', () => {
  it('records the writes of an application without rights on sync-link\'s objects, numbered when read', async () => {
    const { d, app, sql } = await setUp();
    await d.installTracking(customers);
    await app.run(`INSERT INTO customers (name, region_id) VALUES ('New', 1)`);
    await app.run(`UPDATE customers SET name = 'Renamed' WHERE id = 1`);
    await app.run(`DELETE FROM work_orders WHERE customer_id = 2`);
    await app.run(`DELETE FROM customers WHERE id = 2`);
    // Recorded without a number: sync-link numbers changes before reading them.
    expect((await track(sql, 'customers')).map((r) => [r.id, r._sl_version, r._sl_deleted, r._sl_origin])).toEqual([
      [4, null, false, null],
      [1, null, false, null],
      [2, null, true, null],
    ]);
    expect((await d.trackingStatus()).version).toBe(4);
    expect((await track(sql, 'customers')).map((r) => r._sl_version)).toEqual([2, 3, 4]);
    expect((await d.trackingStatus()).tables[0]?.lastChangeAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    // A row changed again has one entry, numbered again.
    await app.run(`UPDATE customers SET name = 'Again' WHERE id = 4`);
    expect((await d.changedSince(4)).version).toBe(5);
    expect((await track(sql, 'customers')).map((r) => [r.id, r._sl_version])).toEqual([
      [1, 3],
      [2, 4],
      [4, 5],
    ]);
  });

  it('numbers changes in the order they become visible: a long transaction is never skipped', async () => {
    const { d, app, sql } = await setUp();
    await d.installTracking(customers);
    const q = { table: customers, columns: ['id', 'name'], key: ['id'], filter: null };
    await app.exec(`BEGIN; UPDATE customers SET name = 'Slow' WHERE id = 1`);
    await sql.run(`UPDATE customers SET name = 'Fast' WHERE id = 2`);
    // Reading never waits for the open transaction, and does not see it.
    const first = await d.readChanges([q], 1, 10);
    expect(first.changes.map((c) => c.row)).toEqual([[2n, 'Fast']]);
    await app.exec('COMMIT');
    // Committed after the device read up to `first.cursor`: it gets a higher number.
    const second = await d.readChanges([q], first.cursor, 10);
    expect(second.changes.map((c) => c.row)).toEqual([[1n, 'Slow']]);
    expect(second.cursor).toBeGreaterThan(first.cursor);
  });

  it('never waits for, nor blocks, a transaction that changes a row again', async () => {
    const { d, app, sql } = await setUp();
    await d.installTracking(customers);
    await sql.run(`UPDATE customers SET name = 'One' WHERE id = 1`);
    await d.trackingStatus(); // numbered
    await app.exec(`BEGIN; UPDATE customers SET name = 'Two' WHERE id = 1`);
    const q = { table: customers, columns: ['id', 'name'], key: ['id'], filter: null };
    expect((await d.readChanges([q], 0, 10)).changes.map((c) => c.row)).toEqual([[1n, 'One']]);
    // Another application writing meanwhile is not held up by sync-link.
    await sql.run(`UPDATE customers SET name = 'Other' WHERE id = 3`);
    await app.exec('COMMIT');
    // Both committed before this read: numbered in the order they were made.
    expect((await d.readChanges([q], 2, 10)).changes.map((c) => c.row)).toEqual([
      [1n, 'Two'],
      [3n, 'Other'],
    ]);
  });

  it('records a changed key as a delete of the old one, also for composite keys', async () => {
    const { d, sql } = await setUp();
    await d.installTracking(t('products'));
    await d.installTracking(t('work_order_lines'));
    await sql.run(`INSERT INTO products (sku, name, price) VALUES ('TMP-1', 'Temp', 1)`);
    await sql.run(`UPDATE products SET sku = 'TMP-2' WHERE sku = 'TMP-1'`);
    await sql.run(`UPDATE work_order_lines SET line_no = 8 WHERE line_no = 2`);
    await d.trackingStatus();
    expect((await track(sql, 'products')).map((r) => [r.sku, r._sl_deleted])).toEqual([
      ['TMP-1', true],
      ['TMP-2', false],
    ]);
    expect((await track(sql, 'work_order_lines')).map((r) => [r.line_no, r._sl_deleted])).toEqual([
      [2, true],
      [8, false],
    ]);
  });

  it('marks a truncated table for reloading', async () => {
    const { d, app, sql } = await setUp();
    await d.installTracking(t('products'));
    await app.run(`UPDATE products SET stock = 1`);
    const before = (await d.trackingStatus()).tables[0]!.sinceVersion;
    await app.exec(`TRUNCATE products CASCADE`);
    expect(await track(sql, 'products')).toEqual([]);
    const after = (await d.trackingStatus()).tables[0]!;
    expect(after.sinceVersion).toBeGreaterThan(before);
    expect(after.state).toBe('ok');
  });

  it('tags the writes of a device with its origin, and only those', async () => {
    const { d, app, sql } = await setUp();
    await d.installTracking(customers);
    await sql.withOrigin('tablet-7', () => sql.run(`UPDATE customers SET name = 'By device' WHERE id = 1`).then(() => undefined));
    await sql.run(`UPDATE customers SET name = 'By the same connection' WHERE id = 2`);
    await app.run(`UPDATE customers SET name = 'By app' WHERE id = 3`);
    await d.trackingStatus();
    expect((await track(sql, 'customers')).map((r) => [r.id, r._sl_origin])).toEqual([
      [1, 'tablet-7'],
      [2, null],
      [3, null],
    ]);
  });
});

describe.skipIf(!server)('postgres tracking: damage and repair', () => {
  it('notices missing, disabled and changed triggers and repairs them', async () => {
    const { d, sql } = await setUp();
    await d.installTracking(customers);
    const state = async () => (await d.trackingStatus()).tables[0]?.state;
    await sql.exec('ALTER TABLE customers DISABLE TRIGGER _sl_changes');
    expect(await state()).toBe('triggers_missing');
    await sql.exec('ALTER TABLE customers ENABLE TRIGGER _sl_changes; DROP TRIGGER _sl_truncate ON customers');
    expect(await state()).toBe('triggers_missing');
    await d.installTracking(customers);
    expect(await state()).toBe('ok');
    await sql.exec(`CREATE OR REPLACE FUNCTION ${sql.meta('_sl_fn_customers')}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$`);
    expect(await state()).toBe('triggers_missing');
    await sql.run(`INSERT INTO customers (name, region_id) VALUES ('A', 1)`);
    await d.installTracking(customers);
    // Repaired: a version of its own, changes before are gone.
    expect((await d.trackingStatus()).tables[0]).toMatchObject({ state: 'ok', sinceVersion: 3 });
    expect(await track(sql, 'customers')).toEqual([]);
  });

  it('notices a rebuilt table, a changed primary key and a dropped table', async () => {
    const { d, sql } = await setUp('CREATE TABLE notes (id int PRIMARY KEY, text text); CREATE TABLE tags (id int PRIMARY KEY); CREATE TABLE kinds (id int PRIMARY KEY);');
    for (const name of ['notes', 'tags', 'kinds']) await d.installTracking(t(name));
    await sql.exec(`DROP TABLE notes; CREATE TABLE notes (uid text PRIMARY KEY, text text); DROP TABLE tags; DROP TABLE kinds; CREATE TABLE kinds (id int PRIMARY KEY);`);
    expect((await d.trackingStatus()).tables.map((x) => [x.name, x.state])).toEqual([
      ['kinds', 'triggers_missing'],
      ['notes', 'key_changed'],
      ['tags', 'table_missing'],
    ]);
  });

  it('never counts backwards when its counter row is lost', async () => {
    const { d, sql } = await setUp();
    await d.installTracking(customers);
    await sql.run(`UPDATE customers SET name = 'x' WHERE id = 1`);
    await sql.run(`UPDATE customers SET name = 'y' WHERE id = 2`);
    await d.trackingStatus(); // 2, 3
    await sql.exec(`DELETE FROM ${sql.meta('_sl_state')}; ALTER SEQUENCE ${sql.meta('_sl_version_seq')} RESTART`);
    await sql.run(`UPDATE customers SET name = 'z' WHERE id = 3`); // the triggers do not need the counter
    expect((await d.trackingStatus()).problem).toMatch(/_sl_state/);
    await d.installTracking(t('regions'));
    // Recreated after the highest version in use (3); the install takes the next one, then the waiting change.
    const status = await d.trackingStatus();
    expect(status.tables.find((x) => x.name === 'regions')?.sinceVersion).toBe(4);
    expect(status.version).toBe(5);
  });
});

describe.skipIf(!server)('postgres tracking: removing', () => {
  it('removes a table, then everything, including its schema', async () => {
    const { d, app, sql } = await setUp();
    await d.installTracking(customers);
    await d.installTracking(t('regions'));
    await d.uninstallTracking(customers);
    await d.uninstallTracking(customers);
    expect((await objects(sql)).filter((o) => o.includes('customers'))).toEqual([]);
    expect((await d.trackingStatus()).tables.map((x) => x.name)).toEqual(['regions']);
    await app.run(`UPDATE customers SET name = 'still works' WHERE id = 1`);

    await d.removeTracking();
    expect(await objects(sql)).toEqual([]);
    expect(await sql.column(`SELECT count(*) FROM pg_namespace WHERE nspname = ?`, PG_META_SCHEMA)).toEqual([0]);
    expect((await d.trackingStatus()).installed).toBe(false);
    await app.run(`UPDATE regions SET name = 'still works' WHERE id = 1`);
  });

  it('keeps a schema it did not create, and gives a new installation id', async () => {
    const { d, sql } = await setUp(`CREATE SCHEMA ${PG_META_SCHEMA}; CREATE TABLE ${PG_META_SCHEMA}.mine (id int);`);
    await d.installTracking(customers);
    const first = (await d.trackingStatus()).installationId;
    await d.removeTracking();
    expect(await sql.column(`SELECT count(*) FROM ${PG_META_SCHEMA}.mine`)).toEqual([0]);
    await d.installTracking(customers);
    expect((await d.trackingStatus()).installationId).not.toBe(first);
  });
});

describe.skipIf(!server)('postgres: reading changes for devices', () => {
  const inRegion = (region: number) => ({ sql: ['region_id = ', ''], params: [region] });

  it('reads changes with the current rows; rows gone or out of the filter have none', async () => {
    const { d, app } = await setUp();
    await d.installTracking(customers);
    await app.run(`UPDATE customers SET name = 'Miller & Sons' WHERE id = 1`);
    await app.run(`UPDATE customers SET region_id = 2 WHERE id = 2`);
    await app.run(`INSERT INTO customers (id, name, region_id) VALUES (10, 'Brief', 1)`);
    await app.run(`DELETE FROM customers WHERE id = 10`);
    const q = { table: customers, columns: ['id', 'name'], key: ['id'], filter: inRegion(1) };
    expect(await d.readChanges([q], 0, 10)).toEqual({
      changes: [
        { table: 0, version: 2, origin: null, key: [1n], row: [1n, 'Miller & Sons'] },
        { table: 0, version: 3, origin: null, key: [2n], row: null },
        { table: 0, version: 4, origin: null, key: [10n], row: null },
      ],
      cursor: 4,
      more: false,
    });
    expect(await d.readChanges([q], 4, 10)).toEqual({ changes: [], cursor: 4, more: false });
  });

  it('merges tables by version and pages', async () => {
    const { d, app } = await setUp();
    await d.installTracking(customers);
    await d.installTracking(t('regions'));
    const qs = [
      { table: customers, columns: ['id'], key: ['id'], filter: null },
      { table: t('regions'), columns: ['id'], key: ['id'], filter: null },
      { table: t('products'), columns: ['sku'], key: ['sku'], filter: null },
    ];
    for (const s of [`UPDATE customers SET name = 'a' WHERE id = 1`, `UPDATE regions SET name = 'b' WHERE id = 1`, `UPDATE customers SET name = 'c' WHERE id = 2`, `UPDATE regions SET name = 'd' WHERE id = 2`]) {
      await app.run(s);
      await d.changedSince(0); // numbered one by one: 3, 4, 5, 6
    }
    const page1 = await d.readChanges(qs, 0, 3);
    expect(page1.changes.map((c) => [c.table, c.version])).toEqual([
      [0, 3],
      [1, 4],
      [0, 5],
    ]);
    expect(page1).toMatchObject({ cursor: 5, more: true });
    const page2 = await d.readChanges(qs, 5, 3);
    expect(page2.changes.map((c) => [c.table, c.version])).toEqual([[1, 6]]);
    expect(page2).toMatchObject({ cursor: 6, more: false });
  });

  it('reports the counter and what changed, by whom', async () => {
    const { d, app, sql } = await setUp();
    expect(await d.changedSince(0)).toEqual({ version: null, installationId: null, tables: [] });
    await d.installTracking(customers);
    await d.installTracking(t('regions'));
    expect(await d.changedSince(2)).toEqual({ version: 2, installationId: expect.any(String), tables: [] });
    await app.run(`UPDATE customers SET name = 'x' WHERE id = 1`);
    await sql.withOrigin('device-1', async () => void (await sql.run(`UPDATE customers SET name = 'y' WHERE id = 2`)));
    await app.run(`UPDATE products SET stock = 1`);
    const changed = await d.changedSince(2);
    expect(changed.version).toBe(4);
    expect(changed.tables).toEqual([{ table: customers, origins: expect.arrayContaining([null, 'device-1']) }]);
    expect((await d.changedSince(4)).tables).toEqual([]);
  });

  it('prunes recorded deletes up to a version and remembers how far', async () => {
    const { d, app, sql } = await setUp();
    expect(await d.pruneDeleted(10)).toBe(0);
    await d.installTracking(t('products')); // 1
    for (const s of [
      `INSERT INTO products (sku, name, price, stock) VALUES ('X-1', 'One', 1, 1)`,
      `INSERT INTO products (sku, name, price, stock) VALUES ('X-2', 'Two', 2, 2)`,
      `DELETE FROM products WHERE sku = 'X-1'`,
      `UPDATE products SET stock = 5 WHERE sku = 'X-2'`,
      `DELETE FROM products WHERE sku = 'X-2'`,
    ]) {
      await app.run(s);
      await d.changedSince(0);
    }
    expect((await d.trackingStatus()).tables[0]!.deletedRows).toBe(2);
    expect(await d.pruneDeleted(5)).toBe(1);
    const status = await d.trackingStatus();
    expect(status.prunedVersion).toBe(5);
    expect((await track(sql, 'products')).map((r) => [r.sku, r._sl_version, r._sl_deleted])).toEqual([['X-2', 6, true]]);
    expect(await d.pruneDeleted(3)).toBe(0);
    expect((await d.trackingStatus()).prunedVersion).toBe(5);
  });
});
