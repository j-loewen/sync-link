import { afterEach, describe, expect, it } from 'vitest';
import { createDialect, DialectError, type Dialect, type MssqlSettings } from '../src';
import { createTestTarget, MSSQL_META_SCHEMA, mssqlPool, mssqlServer, mssqlSql, type TestSql, type TestTarget } from './targets';

const server = mssqlServer();

let target: TestTarget | undefined;
let dialect: Dialect | undefined;
const logins: string[] = [];
afterEach(async () => {
  await dialect?.close();
  dialect = undefined;
  await target?.close();
  target = undefined;
  if (logins.length > 0 && server) {
    const admin = await mssqlPool(server);
    for (const login of logins.splice(0)) await admin.request().batch(`IF SUSER_ID(N'${login}') IS NOT NULL DROP LOGIN [${login}]`);
    await admin.close();
  }
});

/**
 * The sample database, tracked by sync-link; `app` writes as a database user with rights on the
 * tables of dbo (and `other`, if there) only, none on sync-link's schema.
 */
async function setUp(extraSql = '', settings: Partial<MssqlSettings> = {}) {
  target = await createTestTarget({ type: 'mssql', extraSql });
  const s = { ...(target.settings as MssqlSettings), ...settings };
  dialect = createDialect(s);
  await dialect.connect();
  const user = `sl_app_${Math.random().toString(36).slice(2, 10)}`;
  const password = 'App-password-1';
  logins.push(user);
  await target.sql.exec(
    `CREATE LOGIN [${user}] WITH PASSWORD = N'${password}', CHECK_POLICY = OFF; CREATE USER [${user}] FOR LOGIN [${user}];
     GRANT SELECT, INSERT, UPDATE, DELETE ON SCHEMA::dbo TO [${user}];
     IF SCHEMA_ID('other') IS NOT NULL GRANT SELECT, INSERT, UPDATE, DELETE ON SCHEMA::other TO [${user}];`,
  );
  const app = await mssqlSql({ ...server!, user, password }, s.database);
  return { d: dialect, app, sql: target.sql, settings: s };
}

const t = (name: string, schema: string | null = null) => ({ schema, name });
const customers = t('customers');

interface TrackRow {
  _sl_version: number;
  _sl_deleted: boolean;
  _sl_origin: string | null;
  [key: string]: unknown;
}
const track = (sql: TestSql, key: string) => sql.all<TrackRow>(`SELECT * FROM ${sql.meta(`_sl_track_${key}`)} ORDER BY _sl_version`);
const log = (sql: TestSql, key: string) => sql.all<TrackRow>(`SELECT * FROM ${sql.meta(`_sl_log_${key}`)} ORDER BY seq`);
const objects = async (sql: TestSql, schema = MSSQL_META_SCHEMA) =>
  (
    await sql.all<{ o: string }>(
      `SELECT 'r:' + name AS o FROM sys.tables WHERE schema_id = SCHEMA_ID(?) AND name LIKE '!_sl!_%' ESCAPE '!'
       UNION ALL SELECT 's:' + name FROM sys.sequences WHERE schema_id = SCHEMA_ID(?)
       UNION ALL SELECT 't:' + OBJECT_NAME(parent_id) + '.' + name FROM sys.triggers WHERE parent_class = 1 AND name LIKE '!_sl!_%' ESCAPE '!'
       ORDER BY 1`,
      schema,
      schema,
    )
  ).map((r) => r.o);

describe.skipIf(!server)('mssql tracking: installing', () => {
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
      's:_sl_log_seq',
      't:customers._sl_trg_customers',
    ]);
    const status = await d.trackingStatus();
    expect(status).toMatchObject({ installed: true, version: 1, objectsVersion: 1, problem: null });
    expect(status.installationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(status.tables).toEqual([
      { schema: 'dbo', name: 'customers', state: 'ok', keyColumns: ['id'], sinceVersion: 1, installedAt: expect.any(String), lastChangeAt: null, deletedRows: 0 },
    ]);
    expect((await d.introspect()).tables.map((x) => x.name)).not.toContain('_sl_state');
  });

  it('refuses tables it cannot track', async () => {
    const { d } = await setUp();
    await expect(d.installTracking(t('audit_log'))).rejects.toMatchObject({ code: 'no_primary_key' });
    await expect(d.installTracking(t('nope'))).rejects.toMatchObject({ code: 'table_missing' });
    await expect(d.installTracking(t('_sl_state'))).rejects.toBeInstanceOf(DialectError);
    await expect(d.installTracking(t('anything', MSSQL_META_SCHEMA))).rejects.toMatchObject({ code: 'table_missing' });
  });

  it('tracks odd names and tables of other schemas, and keeps their objects apart', async () => {
    const { d, sql } = await setUp(`
      CREATE TABLE [odd ]]name]] table] (code nvarchar(10) PRIMARY KEY); CREATE TABLE odd_name_table (n int PRIMARY KEY);
      EXEC ('CREATE SCHEMA sales'); CREATE TABLE sales.customers (id int PRIMARY KEY);`);
    await d.installTracking(t('odd ]name] table'));
    await d.installTracking(t('odd_name_table'));
    await d.installTracking(t('customers', 'sales'));
    await d.installTracking(customers);
    await sql.run('INSERT INTO [odd ]]name]] table] VALUES (?)', 'a');
    await sql.run('INSERT INTO odd_name_table VALUES (1)');
    await sql.run('INSERT INTO sales.customers VALUES (7)');
    await d.trackingStatus();
    expect((await track(sql, 'odd__name__table')).map((r) => r.code)).toEqual(['a']);
    expect((await track(sql, 'odd_name_table')).map((r) => r.n)).toEqual([1]);
    expect((await track(sql, 'sales_customers')).map((r) => r.id)).toEqual([7]);
    expect((await d.trackingStatus()).tables.map((x) => [x.schema, x.name, x.state])).toEqual([
      ['dbo', 'customers', 'ok'],
      ['dbo', 'odd ]name] table', 'ok'],
      ['dbo', 'odd_name_table', 'ok'],
      ['sales', 'customers', 'ok'],
    ]);
  });
});

describe.skipIf(!server)('mssql tracking: recording changes', () => {
  it("records the writes of an application without rights on sync-link's tables, numbered when read", async () => {
    const { d, app, sql } = await setUp();
    await d.installTracking(customers);
    expect(await app.run(`INSERT INTO customers (name, region_id) VALUES ('New', 1)`)).toBe(1);
    // The application's statements report their own rows, and @@IDENTITY stays its own.
    expect(await app.column(`INSERT INTO customers (name, region_id) VALUES ('Newer', 1); SELECT @@IDENTITY`)).toEqual([5]);
    await app.run(`UPDATE customers SET name = 'Renamed' WHERE id = 1`);
    await app.run(`DELETE FROM work_orders WHERE customer_id = 2`);
    await app.run(`DELETE FROM customers WHERE id = 2`);
    // Logged without a number: sync-link numbers changes before reading them.
    expect((await log(sql, 'customers')).map((r) => [r.id, r._sl_deleted, r._sl_origin])).toEqual([
      [4, false, null],
      [5, false, null],
      [1, false, null],
      [2, true, null],
    ]);
    expect(await track(sql, 'customers')).toEqual([]);
    expect((await d.trackingStatus()).version).toBe(5);
    expect(await log(sql, 'customers')).toEqual([]);
    expect((await track(sql, 'customers')).map((r) => [r.id, r._sl_version])).toEqual([
      [4, 2],
      [5, 3],
      [1, 4],
      [2, 5],
    ]);
    expect((await d.trackingStatus()).tables[0]?.lastChangeAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    // A row changed again has one entry, numbered again; changed twice before numbering: one number.
    await app.run(`UPDATE customers SET name = 'Again' WHERE id = 4`);
    await app.run(`UPDATE customers SET name = 'And again' WHERE id = 4`);
    expect((await d.changedSince(5)).version).toBe(6);
    expect((await track(sql, 'customers')).map((r) => [r.id, r._sl_version])).toEqual([
      [5, 3],
      [1, 4],
      [2, 5],
      [4, 6],
    ]);
  });

  it('lets the trigger write with sync-link\'s rights where ownership chaining does not reach', async () => {
    const { d, app, sql } = await setUp(`
      CREATE USER sl_owner WITHOUT LOGIN; EXEC ('CREATE SCHEMA other AUTHORIZATION sl_owner');
      CREATE TABLE other.notes (id int PRIMARY KEY, text nvarchar(100));`);
    await d.installTracking(t('notes', 'other'));
    expect(await sql.column(`SELECT OBJECT_DEFINITION(OBJECT_ID('other._sl_trg_other_notes'))`)).toEqual([expect.stringContaining('WITH EXECUTE AS SELF')]);
    expect(await sql.column(`SELECT OBJECT_DEFINITION(OBJECT_ID('dbo._sl_trg_customers'))`)).toEqual([null]);
    await d.installTracking(customers);
    expect(await sql.column(`SELECT OBJECT_DEFINITION(OBJECT_ID('dbo._sl_trg_customers'))`)).toEqual([expect.not.stringContaining('EXECUTE AS')]);
    await app.run(`INSERT INTO other.notes VALUES (1, 'by app')`);
    await d.trackingStatus();
    expect((await track(sql, 'other_notes')).map((r) => r.id)).toEqual([1]);
    expect((await d.trackingStatus()).tables.map((x) => x.state)).toEqual(['ok', 'ok']);
  });

  it('works with the rights docs/databases.md lists (no db_owner): its schema and EXECUTE AS SELF triggers', async () => {
    const { app, sql, settings } = await setUp();
    const user = `sl_sync_${Math.random().toString(36).slice(2, 10)}`;
    const password = 'Sync-password-1';
    logins.push(user);
    await sql.exec(
      `CREATE LOGIN [${user}] WITH PASSWORD = N'${password}', CHECK_POLICY = OFF; CREATE USER [${user}] FOR LOGIN [${user}];
       GRANT SELECT, INSERT, UPDATE, DELETE, ALTER ON SCHEMA::dbo TO [${user}];
       GRANT CREATE TABLE, CREATE SCHEMA TO [${user}];`,
    );
    const d = createDialect({ ...settings, user, password });
    try {
      await d.connect();
      await d.installTracking(customers);
      expect(await sql.column(`SELECT USER_NAME(principal_id) FROM sys.schemas WHERE name = ?`, MSSQL_META_SCHEMA)).toEqual([user]);
      expect(await sql.column(`SELECT OBJECT_DEFINITION(OBJECT_ID('dbo._sl_trg_customers'))`)).toEqual([expect.stringContaining('WITH EXECUTE AS SELF')]);
      await app.run(`UPDATE customers SET name = 'By app' WHERE id = 1`);
      const status = await d.trackingStatus();
      expect(status).toMatchObject({ version: 2, problem: null });
      expect(status.tables.map((x) => x.state)).toEqual(['ok']);
      await d.session('dev', (s) => s.update(customers, { columns: ['id'], values: [2n] }, [{ column: 'name', type: { kind: 'text' }, value: 'By device' }]));
      const read = await d.readChanges([{ table: customers, columns: ['name'], key: ['id'], filter: null }], 0, 10);
      expect(read.changes.map((c) => [c.key, c.origin, c.row])).toEqual([
        [[1n], null, ['By app']],
        [[2n], 'dev', ['By device']],
      ]);
      await d.removeTracking();
      expect(await objects(sql)).toEqual([]);
      expect(await sql.column(`SELECT count(*) FROM sys.schemas WHERE name = ?`, MSSQL_META_SCHEMA)).toEqual([0]);
    } finally {
      await d.close();
    }
  });

  it('numbers changes in the order they become visible: a long transaction is never skipped', async () => {
    const { d, app, sql } = await setUp();
    await d.installTracking(customers);
    const q = { table: customers, columns: ['id', 'name'], key: ['id'], filter: null };
    await app.exec(`BEGIN TRANSACTION; UPDATE customers SET name = 'Slow' WHERE id = 1`);
    await sql.run(`UPDATE customers SET name = 'Fast' WHERE id = 2`);
    // Numbering skips the open transaction's log rows instead of waiting for them.
    const first = await d.readChanges([q], 1, 10);
    expect(first.changes.map((c) => c.row)).toEqual([[2n, 'Fast']]);
    await app.exec('COMMIT');
    // Committed after the device read up to `first.cursor`: it gets a higher number.
    const second = await d.readChanges([q], first.cursor, 10);
    expect(second.changes.map((c) => c.row)).toEqual([[1n, 'Slow']]);
    expect(second.cursor).toBeGreaterThan(first.cursor);
  });

  it('with snapshot isolation allowed, never waits for nor blocks a transaction that changes a row again', async () => {
    const { d, app, sql } = await setUp('ALTER DATABASE CURRENT SET ALLOW_SNAPSHOT_ISOLATION ON;');
    await d.installTracking(customers);
    await sql.run(`UPDATE customers SET name = 'One' WHERE id = 1`);
    await d.trackingStatus(); // numbered
    await app.exec(`BEGIN TRANSACTION; UPDATE customers SET name = 'Two' WHERE id = 1`);
    const q = { table: customers, columns: ['id', 'name'], key: ['id'], filter: null };
    expect((await d.readChanges([q], 0, 10)).changes.map((c) => c.row)).toEqual([[1n, 'One']]);
    // Another application writing meanwhile is not held up by sync-link.
    await sql.run(`UPDATE customers SET name = 'Other' WHERE id = 3`);
    await app.exec('COMMIT');
    expect((await d.readChanges([q], 2, 10)).changes.map((c) => c.row)).toEqual([
      [1n, 'Two'],
      [3n, 'Other'],
    ]);
  });

  it('without snapshot isolation, waits for a row that another transaction holds, then reads it committed', async () => {
    const { d, app, sql } = await setUp();
    await d.installTracking(customers);
    await sql.run(`UPDATE customers SET name = 'One' WHERE id = 1`);
    await d.trackingStatus();
    await app.exec(`BEGIN TRANSACTION; UPDATE customers SET name = 'Two' WHERE id = 1`);
    const q = { table: customers, columns: ['id', 'name'], key: ['id'], filter: null };
    const commit = new Promise((resolve) => setTimeout(resolve, 1000)).then(() => app.exec('COMMIT'));
    const started = Date.now();
    const read = await d.readChanges([q], 0, 10);
    await commit;
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    // The change of version 2 with the row as it is now; the commit's own change comes next.
    expect(read.changes.map((c) => [c.version, c.row])).toEqual([[2, [1n, 'Two']]]);
    expect((await d.readChanges([q], read.cursor, 10)).changes.map((c) => c.row)).toEqual([[1n, 'Two']]);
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

  it('records many changes at once (numbered in chunks)', async () => {
    const { d, app, sql } = await setUp('CREATE TABLE numbers (n int PRIMARY KEY, v int);');
    await d.installTracking(t('numbers'));
    await app.exec(`WITH x AS (SELECT TOP (12000) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) - 1 AS n FROM sys.all_objects a CROSS JOIN sys.all_objects b) INSERT INTO numbers SELECT n, 0 FROM x`);
    await app.exec('UPDATE numbers SET v = 1 WHERE n < 10');
    expect((await d.trackingStatus()).version).toBe(1 + 12_000 + 10);
    expect(await sql.column(`SELECT COUNT(*) FROM ${sql.meta('_sl_track_numbers')}`)).toEqual([12_000]);
    const q = { table: t('numbers'), columns: ['n', 'v'], key: ['n'], filter: null };
    const last = await d.readChanges([q], 12_001, 100);
    // One statement's rows are logged in the order the server changed them.
    expect(last.changes.map((c) => c.row).sort((a, b) => Number(a![0]) - Number(b![0]))).toEqual(Array.from({ length: 10 }, (_, i) => [i, 1]));
  });

  it('does not see TRUNCATE (it runs no triggers); repairing makes devices reload the table', async () => {
    const { d, sql } = await setUp('CREATE TABLE notes (id int PRIMARY KEY); INSERT INTO notes VALUES (1), (2);');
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

describe.skipIf(!server)('mssql tracking: damage and repair', () => {
  it('notices a missing, disabled or changed trigger and repairs it', async () => {
    const { d, sql } = await setUp();
    await d.installTracking(customers);
    const state = async () => (await d.trackingStatus()).tables[0]?.state;
    await sql.exec('DROP TRIGGER _sl_trg_customers');
    expect(await state()).toBe('triggers_missing');
    await d.installTracking(customers);
    expect(await state()).toBe('ok');
    await sql.exec('DISABLE TRIGGER _sl_trg_customers ON customers');
    expect(await state()).toBe('triggers_missing');
    await d.installTracking(customers);
    expect(await state()).toBe('ok');
    await sql.exec(`DROP TRIGGER _sl_trg_customers`);
    await sql.exec(`CREATE TRIGGER _sl_trg_customers ON customers AFTER INSERT, UPDATE, DELETE AS SET NOCOUNT ON`);
    expect(await state()).toBe('triggers_missing');
    await sql.run(`INSERT INTO customers (name, region_id) VALUES ('A', 1)`);
    await d.installTracking(customers);
    // Repaired: a version of its own, changes before are gone.
    expect((await d.trackingStatus()).tables[0]).toMatchObject({ state: 'ok', sinceVersion: 4 });
    expect(await track(sql, 'customers')).toEqual([]);
  });

  it('notices a rebuilt table, a changed primary key and a dropped table', async () => {
    const { d, sql } = await setUp('CREATE TABLE notes (id int PRIMARY KEY, text nvarchar(max)); CREATE TABLE tags (id int PRIMARY KEY); CREATE TABLE kinds (id int PRIMARY KEY);');
    for (const name of ['notes', 'tags', 'kinds']) await d.installTracking(t(name));
    await sql.exec(`DROP TABLE notes; CREATE TABLE notes (uid varchar(10) PRIMARY KEY, text nvarchar(max)); DROP TABLE tags; DROP TABLE kinds; CREATE TABLE kinds (id int PRIMARY KEY);`);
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
    await sql.run(`UPDATE customers SET name = 'z' WHERE id = 3`); // the trigger does not need the counter
    expect((await d.trackingStatus()).problem).toMatch(/_sl_state/);
    await d.installTracking(t('regions'));
    // Recreated after the highest version in use (3); the install takes the next one, then the waiting change.
    const status = await d.trackingStatus();
    expect(status.tables.find((x) => x.name === 'regions')?.sinceVersion).toBe(4);
    expect(status.version).toBe(5);
  });
});

describe.skipIf(!server)('mssql tracking: removing', () => {
  it('removes a table, then everything, the schema it created included', async () => {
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
    expect(await sql.column('SELECT COUNT(*) FROM sys.schemas WHERE name = ?', MSSQL_META_SCHEMA)).toEqual([0]);
    expect((await d.trackingStatus()).installed).toBe(false);
    await app.run(`UPDATE regions SET name = 'still works' WHERE id = 1`);
  });

  it('keeps a schema it did not create, and gives a new installation id', async () => {
    const { d, sql } = await setUp(`EXEC ('CREATE SCHEMA tools'); CREATE TABLE tools.mine (id int);`, { metaSchema: 'tools' });
    await d.installTracking(customers);
    expect((await objects(sql, 'tools')).filter((o) => o.startsWith('r:'))).toHaveLength(7);
    const first = (await d.trackingStatus()).installationId;
    await d.removeTracking();
    expect(await objects(sql, 'tools')).toEqual([]);
    expect(await sql.column('SELECT COUNT(*) FROM tools.mine')).toEqual([0]);
    await d.installTracking(customers);
    expect((await d.trackingStatus()).installationId).not.toBe(first);
  });
});

describe.skipIf(!server)('mssql: reading changes for devices', () => {
  const inRegion = (region: number) => ({ sql: ['region_id = ', ''], params: [region] });

  it('reads changes with the current rows; rows gone or out of the filter have none', async () => {
    const { d, app } = await setUp();
    await d.installTracking(customers);
    await app.run(`UPDATE customers SET name = 'Miller & Sons' WHERE id = 1`);
    await app.run(`UPDATE customers SET region_id = 2 WHERE id = 2`);
    await app.run(`INSERT INTO customers (name, region_id) VALUES ('Brief', 1)`);
    await app.run(`DELETE FROM customers WHERE id = 4`);
    const q = { table: customers, columns: ['id', 'name', 'created_at'], key: ['id'], filter: inRegion(1) };
    expect(await d.readChanges([q], 0, 10)).toEqual({
      changes: [
        { table: 0, version: 2, origin: null, key: [1n], row: [1n, 'Miller & Sons', expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/)] },
        { table: 0, version: 3, origin: null, key: [2n], row: null },
        { table: 0, version: 4, origin: null, key: [4n], row: null },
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
    expect(changed.tables).toEqual([{ table: { schema: 'dbo', name: 'customers' }, origins: expect.arrayContaining([null, 'device-1']) }]);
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
