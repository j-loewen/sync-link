import { afterEach, describe, expect, it } from 'vitest';
import { createDialect, DialectError, type Dialect, type MysqlSettings } from '../src';
import { createTestTarget, mysqlAdmin, mysqlServer, mysqlSql, type TestSql, type TestTarget } from './targets';

const server = mysqlServer();

let target: TestTarget | undefined;
let dialect: Dialect | undefined;
const cleanUp: string[] = [];
afterEach(async () => {
  await dialect?.close();
  dialect = undefined;
  await target?.close();
  target = undefined;
  if (cleanUp.length > 0 && server) {
    const admin = await mysqlAdmin(server);
    for (const statement of cleanUp.splice(0)) await admin.query(statement);
    await admin.end();
  }
});

/** The sample database, tracked by sync-link; `app` writes as a database user without any rights on sync-link's tables. */
async function setUp(extraSql = '', settings: Partial<MysqlSettings> = {}) {
  target = await createTestTarget({ type: 'mysql', extraSql });
  const s = { ...(target.settings as MysqlSettings), ...settings };
  dialect = createDialect(s);
  await dialect.connect();
  const user = `sl_app_${Math.random().toString(36).slice(2, 10)}`;
  const password = 'app-password';
  cleanUp.push(`DROP USER IF EXISTS '${user}'@'%'`);
  await target.sql.exec(`CREATE USER '${user}'@'%' IDENTIFIED BY '${password}'; GRANT SELECT, INSERT, UPDATE, DELETE, DROP ON \`${s.database}\`.* TO '${user}'@'%';`);
  const app = await mysqlSql({ ...server!, user, password }, s.database);
  return { d: dialect, app, sql: target.sql, settings: s };
}

const t = (name: string) => ({ schema: null, name });
const customers = t('customers');

interface TrackRow {
  _sl_version: number;
  _sl_deleted: number;
  _sl_origin: string | null;
  [key: string]: unknown;
}
const track = (sql: TestSql, key: string) => sql.all<TrackRow>(`SELECT * FROM ${sql.meta(`_sl_track_${key}`)} ORDER BY _sl_version`);
const log = (sql: TestSql, key: string) => sql.all<TrackRow>(`SELECT * FROM ${sql.meta(`_sl_log_${key}`)} ORDER BY seq`);
const objects = async (sql: TestSql, database?: string) =>
  (
    await sql.all<{ o: string }>(
      `SELECT CONCAT('r:', TABLE_NAME) AS o FROM information_schema.TABLES WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME LIKE '!_sl!_%' ESCAPE '!'
       UNION ALL SELECT CONCAT('t:', EVENT_OBJECT_TABLE, '.', TRIGGER_NAME) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME LIKE '!_sl!_%' ESCAPE '!'
       ORDER BY 1`,
      database ?? null,
    )
  ).map((r) => r.o);

describe.skipIf(!server)('mysql tracking: installing', () => {
  it('is not installed in a fresh database', async () => {
    const { d } = await setUp();
    expect(await d.trackingStatus()).toEqual({ installed: false, installationId: null, version: null, objectsVersion: null, prunedVersion: 0, problem: null, tables: [] });
  });

  it('creates its objects and reports the table', async () => {
    const { d, sql } = await setUp();
    await d.installTracking(customers);
    expect(await objects(sql)).toEqual([
      'r:_sl_batches',
      'r:_sl_keys',
      'r:_sl_log_customers',
      'r:_sl_meta',
      'r:_sl_state',
      'r:_sl_tables',
      'r:_sl_track_customers',
      't:customers._sl_del_customers',
      't:customers._sl_ins_customers',
      't:customers._sl_upd_customers',
    ]);
    const status = await d.trackingStatus();
    expect(status).toMatchObject({ installed: true, version: 1, objectsVersion: 1, problem: null });
    expect(status.installationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(status.tables).toEqual([
      { schema: null, name: 'customers', state: 'ok', keyColumns: ['id'], sinceVersion: 1, installedAt: expect.any(String), lastChangeAt: null, deletedRows: 0 },
    ]);
    expect((await d.introspect()).tables.map((x) => x.name)).not.toContain('_sl_state');
  });

  it('refuses tables it cannot track', async () => {
    const { d } = await setUp();
    await expect(d.installTracking(t('audit_log'))).rejects.toMatchObject({ code: 'no_primary_key' });
    await expect(d.installTracking(t('nope'))).rejects.toMatchObject({ code: 'table_missing' });
    await expect(d.installTracking(t('_sl_state'))).rejects.toBeInstanceOf(DialectError);
    await expect(d.installTracking({ schema: 'mysql', name: 'user' })).rejects.toMatchObject({ code: 'table_missing' });
  });

  it('tracks odd names and keeps their objects apart', async () => {
    const { d, sql } = await setUp('CREATE TABLE `odd ``name`` table` (code VARCHAR(10) PRIMARY KEY); CREATE TABLE `odd_name_table` (n INT PRIMARY KEY);');
    await d.installTracking(t('odd `name` table'));
    await d.installTracking(t('odd_name_table'));
    await sql.run('INSERT INTO `odd ``name`` table` VALUES (?)', 'a');
    await sql.run('INSERT INTO odd_name_table VALUES (1)');
    await d.trackingStatus();
    expect((await track(sql, 'odd__name__table')).map((r) => r.code)).toEqual(['a']);
    expect((await track(sql, 'odd_name_table')).map((r) => r.n)).toEqual([1]);
    expect((await d.trackingStatus()).tables.map((x) => [x.name, x.state])).toEqual([
      ['odd `name` table', 'ok'],
      ['odd_name_table', 'ok'],
    ]);
  });
});

describe.skipIf(!server)('mysql tracking: recording changes', () => {
  it("records the writes of an application without rights on sync-link's tables, numbered when read", async () => {
    const { d, app, sql } = await setUp();
    await d.installTracking(customers);
    await app.run(`INSERT INTO customers (name, region_id) VALUES ('New', 1)`);
    await app.run(`UPDATE customers SET name = 'Renamed' WHERE id = 1`);
    await app.run(`DELETE FROM work_orders WHERE customer_id = 2`);
    await app.run(`DELETE FROM customers WHERE id = 2`);
    // Logged without a number: sync-link numbers changes before reading them.
    expect((await log(sql, 'customers')).map((r) => [r.id, r._sl_deleted, r._sl_origin])).toEqual([
      [4, 0, null],
      [1, 0, null],
      [2, 1, null],
    ]);
    expect(await track(sql, 'customers')).toEqual([]);
    expect((await d.trackingStatus()).version).toBe(4);
    expect(await log(sql, 'customers')).toEqual([]);
    expect((await track(sql, 'customers')).map((r) => [r.id, r._sl_version])).toEqual([
      [4, 2],
      [1, 3],
      [2, 4],
    ]);
    expect((await d.trackingStatus()).tables[0]?.lastChangeAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    // A row changed again has one entry, numbered again; changed twice before numbering: one number.
    await app.run(`UPDATE customers SET name = 'Again' WHERE id = 4`);
    await app.run(`UPDATE customers SET name = 'And again' WHERE id = 4`);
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
    await app.exec(`START TRANSACTION; UPDATE customers SET name = 'Slow' WHERE id = 1`);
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
    await app.exec(`START TRANSACTION; UPDATE customers SET name = 'Two' WHERE id = 1`);
    const q = { table: customers, columns: ['id', 'name'], key: ['id'], filter: null };
    expect((await d.readChanges([q], 0, 10)).changes.map((c) => c.row)).toEqual([[1n, 'One']]);
    // Another application writing meanwhile is not held up by sync-link.
    await sql.run(`UPDATE customers SET name = 'Other' WHERE id = 3`);
    await app.exec('COMMIT');
    // Both committed before this read: numbered in the order they were logged.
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
      ['TMP-1', 1],
      ['TMP-2', 0],
    ]);
    expect((await track(sql, 'work_order_lines')).map((r) => [r.line_no, r._sl_deleted])).toEqual([
      [2, 1],
      [8, 0],
    ]);
  });

  it('records many changes at once (numbered in chunks)', async () => {
    const { d, app, sql } = await setUp('CREATE TABLE numbers (n INT PRIMARY KEY, v INT);');
    await d.installTracking(t('numbers'));
    const values = Array.from({ length: 12_000 }, (_, i) => `(${i}, 0)`).join(', ');
    await app.exec(`INSERT INTO numbers VALUES ${values}`);
    await app.exec('UPDATE numbers SET v = 1 WHERE n < 10');
    expect((await d.trackingStatus()).version).toBe(1 + 12_000 + 10);
    expect(await sql.column(`SELECT COUNT(*) FROM ${sql.meta('_sl_track_numbers')}`)).toEqual([12_000]);
    const q = { table: t('numbers'), columns: ['n', 'v'], key: ['n'], filter: null };
    const last = await d.readChanges([q], 12_001, 100);
    expect(last.changes.map((c) => c.row)).toEqual(Array.from({ length: 10 }, (_, i) => [i, 1]));
  });

  it('does not see TRUNCATE (MySQL runs no triggers for it); repairing makes devices reload the table', async () => {
    const { d, sql } = await setUp('CREATE TABLE notes (id INT PRIMARY KEY); INSERT INTO notes VALUES (1), (2);');
    await d.installTracking(t('notes'));
    await sql.exec('TRUNCATE TABLE notes');
    const status = await d.trackingStatus();
    expect(status.version).toBe(1);
    expect(status.tables[0]).toMatchObject({ state: 'ok', sinceVersion: 1 });
    await d.installTracking(t('notes'));
    expect((await d.trackingStatus()).tables[0]?.sinceVersion).toBe(2);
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

describe.skipIf(!server)('mysql tracking: damage and repair', () => {
  it('notices missing and changed triggers and repairs them', async () => {
    const { d, sql } = await setUp();
    await d.installTracking(customers);
    const state = async () => (await d.trackingStatus()).tables[0]?.state;
    await sql.exec('DROP TRIGGER _sl_upd_customers');
    expect(await state()).toBe('triggers_missing');
    await d.installTracking(customers);
    expect(await state()).toBe('ok');
    await sql.exec(`DROP TRIGGER _sl_del_customers; CREATE TRIGGER _sl_del_customers AFTER DELETE ON customers FOR EACH ROW SET @x = 1`);
    expect(await state()).toBe('triggers_missing');
    await sql.run(`INSERT INTO customers (name, region_id) VALUES ('A', 1)`);
    await d.installTracking(customers);
    // Repaired: a version of its own, changes before are gone.
    expect((await d.trackingStatus()).tables[0]).toMatchObject({ state: 'ok', sinceVersion: 3 });
    expect(await track(sql, 'customers')).toEqual([]);
  });

  it('notices a rebuilt table, a changed primary key and a dropped table', async () => {
    const { d, sql } = await setUp('CREATE TABLE notes (id INT PRIMARY KEY, text TEXT); CREATE TABLE tags (id INT PRIMARY KEY); CREATE TABLE kinds (id INT PRIMARY KEY);');
    for (const name of ['notes', 'tags', 'kinds']) await d.installTracking(t(name));
    await sql.exec(`DROP TABLE notes; CREATE TABLE notes (uid VARCHAR(10) PRIMARY KEY, text TEXT); DROP TABLE tags; DROP TABLE kinds; CREATE TABLE kinds (id INT PRIMARY KEY);`);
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
    await sql.exec(`DELETE FROM ${sql.meta('_sl_state')}`);
    await sql.run(`UPDATE customers SET name = 'z' WHERE id = 3`); // the triggers do not need the counter
    expect((await d.trackingStatus()).problem).toMatch(/_sl_state/);
    await d.installTracking(t('regions'));
    // Recreated after the highest version in use (3); the install takes the next one, then the waiting change.
    const status = await d.trackingStatus();
    expect(status.tables.find((x) => x.name === 'regions')?.sinceVersion).toBe(4);
    expect(status.version).toBe(5);
  });
});

describe.skipIf(!server)('mysql tracking: removing', () => {
  it('removes a table, then everything', async () => {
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
    expect((await d.trackingStatus()).installed).toBe(false);
    await app.run(`UPDATE regions SET name = 'still works' WHERE id = 1`);
  });

  it('keeps its tables in a database of their own (DB_META_SCHEMA), and removes it again', async () => {
    const metaDb = `sl_meta_${Math.random().toString(36).slice(2, 10)}`;
    cleanUp.push(`DROP DATABASE IF EXISTS \`${metaDb}\``);
    const { d, app, sql } = await setUp('', { metaSchema: metaDb });
    await d.installTracking(customers);
    expect(await objects(sql)).toEqual(['t:customers._sl_del_customers', 't:customers._sl_ins_customers', 't:customers._sl_upd_customers']);
    expect((await objects(sql, metaDb)).filter((o) => o.startsWith('r:'))).toHaveLength(7);
    await app.run(`UPDATE customers SET name = 'x' WHERE id = 1`);
    const q = { table: customers, columns: ['id', 'name'], key: ['id'], filter: null };
    expect((await d.readChanges([q], 1, 10)).changes.map((c) => c.row)).toEqual([[1n, 'x']]);
    await d.removeTracking();
    expect(await objects(sql)).toEqual([]);
    expect(await sql.column('SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', metaDb)).toEqual([0]);
  });

  it('keeps a database it did not create, and gives a new installation id', async () => {
    const metaDb = `sl_meta_${Math.random().toString(36).slice(2, 10)}`;
    cleanUp.push(`DROP DATABASE IF EXISTS \`${metaDb}\``);
    const { d, sql } = await setUp('', { metaSchema: metaDb });
    await sql.exec(`CREATE DATABASE \`${metaDb}\`; CREATE TABLE \`${metaDb}\`.mine (id INT)`);
    await d.installTracking(customers);
    const first = (await d.trackingStatus()).installationId;
    await d.removeTracking();
    expect(await sql.column(`SELECT COUNT(*) FROM \`${metaDb}\`.mine`)).toEqual([0]);
    await d.installTracking(customers);
    expect((await d.trackingStatus()).installationId).not.toBe(first);
  });
});

describe.skipIf(!server)('mysql: reading changes for devices', () => {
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
    expect((await track(sql, 'products')).map((r) => [r.sku, r._sl_version, r._sl_deleted])).toEqual([['X-2', 6, 1]]);
    expect(await d.pruneDeleted(3)).toBe(0);
    expect((await d.trackingStatus()).prunedVersion).toBe(5);
  });
});
