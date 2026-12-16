import { afterEach, describe, expect, it } from 'vitest';
import oracledb from 'oracledb';
import { createDialect, DialectError, type Dialect, type OracleSettings } from '../src';
import { createOracleUser, createTestTarget, dropOracleUser, ORACLE_SERVICE, ORACLE_TEST_PASSWORD, oracleServer, oracleSql, type TestSql, type TestTarget } from './targets';

const server = oracleServer();
const PASSWORD = ORACLE_TEST_PASSWORD;

let target: TestTarget | undefined;
let dialect: Dialect | undefined;
const users: string[] = [];
const sessions: oracledb.Connection[] = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) await s.close().catch(() => undefined);
  await dialect?.close();
  dialect = undefined;
  await target?.close();
  target = undefined;
  for (const user of users.splice(0)) await dropOracleUser(server!, user);
});

const newUser = async (prefix: string, grants: string) => {
  const user = `${prefix}_${Math.random().toString(36).slice(2, 10)}`.toUpperCase();
  users.push(user);
  await createOracleUser(server!, user, grants);
  return user;
};
/** SQL as SYSTEM (creating other schemas' tables, granting). */
async function asSystem(...statements: string[]) {
  const admin = await oracledb.getConnection({ user: server!.user, password: server!.password, connectString: `${server!.host}:${server!.port}/${ORACLE_SERVICE}` });
  try {
    for (const s of statements) await admin.execute(s);
  } finally {
    await admin.close();
  }
}

/**
 * The sample schema, tracked by sync-link (connected as the schema's owner); `app` writes as
 * another user with rights on the sample's tables only, none on sync-link's objects.
 */
async function setUp(extraSql = '', settings: Partial<OracleSettings> = {}) {
  target = await createTestTarget({ type: 'oracle', extraSql });
  const s = { ...(target.settings as OracleSettings), ...settings };
  dialect = createDialect(s);
  await dialect.connect();
  const app = await appUser(s.user);
  return { d: dialect, app, sql: target.sql, settings: s };
}

/** A user that may change the tables of a schema, writing to them with the schema as its current one. */
async function appUser(owner: string): Promise<TestSql> {
  const user = await newUser('SL_APP', 'CREATE SESSION');
  const tables = await target!.sql.column<string>(`SELECT table_name FROM user_tables WHERE table_name NOT LIKE '\\_sl\\_%' ESCAPE '\\' AND temporary = 'N'`);
  for (const table of tables) await target!.sql.exec(`GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO "${user}"`);
  const app = await oracleSql(server!, user, PASSWORD);
  await app.exec(`ALTER SESSION SET CURRENT_SCHEMA = "${owner}"`);
  return app;
}

/** A transaction of its own that stays open until `commit`. */
async function openTransaction(user: string, ...statements: string[]) {
  const c = await oracledb.getConnection({ user, password: PASSWORD, connectString: `${server!.host}:${server!.port}/${ORACLE_SERVICE}` });
  sessions.push(c);
  for (const s of statements) await c.execute(s);
  return { commit: () => c.commit(), rollback: () => c.rollback() };
}

const t = (name: string, schema: string | null = null) => ({ schema, name });
const customers = t('customers');

interface TrackRow {
  _sl_version: number;
  _sl_deleted: number;
  _sl_origin: string | null;
  [key: string]: unknown;
}
const track = (sql: TestSql, key: string) => sql.all<TrackRow>(`SELECT * FROM ${sql.meta(`_sl_track_${key}`)} ORDER BY "_sl_version"`);
const log = (sql: TestSql, key: string) => sql.all<TrackRow>(`SELECT * FROM ${sql.meta(`_sl_log_${key}`)} ORDER BY "_sl_seq"`);
/** sync-link's tables, sequences and triggers in a schema (the connection's own by default; another one as SYSTEM sees it). */
async function objects(sql: TestSql, schema?: string): Promise<string[]> {
  const query = (view: string, owner: string) =>
    `SELECT DECODE(object_type, 'TRIGGER', 'g', 'SEQUENCE', 's', 't') || ':' || object_name AS o FROM ${view}
     WHERE owner = ${owner} AND object_name LIKE '\\_sl\\_%' ESCAPE '\\' AND object_type IN ('TABLE', 'SEQUENCE', 'TRIGGER') ORDER BY 1`;
  if (!schema) return (await sql.all<{ o: string }>(query('all_objects', 'USER'))).map((r) => r.o);
  const admin = await oracledb.getConnection({ user: server!.user, password: server!.password, connectString: `${server!.host}:${server!.port}/${ORACLE_SERVICE}` });
  try {
    return ((await admin.execute<[string]>(query('dba_objects', ':1'), [schema])).rows ?? []).map((r) => r[0]);
  } finally {
    await admin.close();
  }
}

describe.skipIf(!server)('oracle tracking: installing', () => {
  it('is not installed in a fresh database', async () => {
    const { d } = await setUp();
    expect(await d.trackingStatus()).toEqual({ installed: false, installationId: null, version: null, objectsVersion: null, prunedVersion: 0, problem: null, tables: [] });
  });

  it('creates its objects in its own schema and reports the table', async () => {
    const { d, sql } = await setUp();
    await d.installTracking(customers);
    expect(await objects(sql)).toEqual([
      'g:_sl_trg_customers',
      's:_sl_log_seq',
      't:_sl_batches',
      't:_sl_keys',
      't:_sl_locks',
      't:_sl_log_customers',
      't:_sl_meta',
      't:_sl_origin',
      't:_sl_state',
      't:_sl_tables',
      't:_sl_track_customers',
    ]);
    const status = await d.trackingStatus();
    expect(status).toMatchObject({ installed: true, version: 1, objectsVersion: 1, problem: null });
    expect(status.installationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(status.tables).toEqual([
      { schema: null, name: 'customers', state: 'ok', keyColumns: ['id'], sinceVersion: 1, installedAt: expect.any(String), lastChangeAt: null, deletedRows: 0 },
    ]);
    expect((await d.introspect()).tables.map((x) => x.name)).not.toContain('_sl_state');
    // The trigger compiled, and is enabled.
    expect(await sql.all(`SELECT status FROM user_objects WHERE object_name = '_sl_trg_customers'`)).toEqual([{ status: 'VALID' }]);
  });

  it('refuses tables it cannot track', async () => {
    const { d } = await setUp();
    await expect(d.installTracking(t('audit_log'))).rejects.toMatchObject({ code: 'no_primary_key' });
    await expect(d.installTracking(t('nope'))).rejects.toMatchObject({ code: 'table_missing' });
    await expect(d.installTracking(t('_sl_state'))).rejects.toBeInstanceOf(DialectError);
  });

  it('tracks odd names and tables of other schemas (with CREATE ANY TRIGGER), and keeps their objects apart', async () => {
    const { d, sql, settings } = await setUp(`CREATE TABLE "Odd Name" ("Code" VARCHAR2(10) PRIMARY KEY); CREATE TABLE odd_name (n NUMBER(9) PRIMARY KEY);`);
    const sales = await newUser('SL_SALES', 'CREATE SESSION');
    await asSystem(
      `CREATE TABLE "${sales}".customers (id NUMBER(9) PRIMARY KEY)`,
      `GRANT SELECT, INSERT, UPDATE, DELETE ON "${sales}".customers TO "${settings.user}"`,
      `GRANT CREATE ANY TRIGGER TO "${settings.user}"`,
    );
    await d.installTracking(t('Odd Name'));
    await d.installTracking(t('odd_name'));
    await d.installTracking(t('customers', sales.toLowerCase()));
    await d.installTracking(customers);
    await sql.run('INSERT INTO "Odd Name" VALUES (?)', 'a');
    await sql.run('INSERT INTO odd_name VALUES (1)');
    await sql.run(`INSERT INTO "${sales}".customers VALUES (7)`);
    await d.trackingStatus();
    expect((await track(sql, 'odd_name_2')).map((r) => r.n)).toEqual([1]);
    expect((await track(sql, 'odd_name')).map((r) => r.Code)).toEqual(['a']);
    expect((await track(sql, `${sales.toLowerCase()}_customers`)).map((r) => r.id)).toEqual([7]);
    expect((await d.trackingStatus()).tables.map((x) => [x.schema, x.name, x.state])).toEqual([
      [null, 'Odd Name', 'ok'],
      [null, 'customers', 'ok'],
      [null, 'odd_name', 'ok'],
      [sales.toLowerCase(), 'customers', 'ok'],
    ]);
  });
});

describe.skipIf(!server)('oracle tracking: recording changes', () => {
  it("records the writes of an application without rights on sync-link's tables, numbered when read", async () => {
    const { d, app, sql } = await setUp();
    await d.installTracking(customers);
    expect(await app.run(`INSERT INTO customers (name, region_id) VALUES ('New', 1)`)).toBe(1);
    expect(await app.run(`INSERT INTO customers (name, region_id) VALUES ('Newer', 1)`)).toBe(1);
    await app.run(`UPDATE customers SET name = 'Renamed' WHERE id = 1`);
    await app.run(`DELETE FROM work_orders WHERE customer_id = 2`);
    await app.run(`DELETE FROM customers WHERE id = 2`);
    // Logged without a number: sync-link numbers changes before reading them.
    expect((await log(sql, 'customers')).map((r) => [r.id, r._sl_deleted, r._sl_origin])).toEqual([
      [4, 0, null],
      [5, 0, null],
      [1, 0, null],
      [2, 1, null],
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

  it('works as a user of its own with the privileges docs/databases.md lists: tables of another schema, objects in its own', async () => {
    const { app, sql, settings } = await setUp();
    const user = await newUser('SL_SYNC', 'CREATE SESSION, CREATE TABLE, CREATE SEQUENCE, CREATE ANY TRIGGER');
    const tables = await sql.column<string>(`SELECT table_name FROM user_tables WHERE table_name NOT LIKE '\\_sl\\_%' ESCAPE '\\'`);
    for (const table of tables) await sql.exec(`GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO "${user}"`);
    const owner = settings.user.toLowerCase();
    const theirs = t('customers', owner);
    const d = createDialect({ ...settings, user, password: PASSWORD });
    try {
      await d.connect();
      expect((await d.introspect()).tables.map((x) => `${x.schema}.${x.name}`)).toContain(`${owner}.customers`);
      await d.installTracking(theirs);
      expect((await objects(sql, user)).filter((o) => o.startsWith('g:'))).toEqual([`g:_sl_trg_${owner}_customers`]);
      expect(await objects(sql)).toEqual([]);
      await app.run(`UPDATE customers SET name = 'By app' WHERE id = 1`);
      const status = await d.trackingStatus();
      expect(status).toMatchObject({ version: 2, problem: null });
      expect(status.tables.map((x) => [x.schema, x.name, x.state])).toEqual([[owner, 'customers', 'ok']]);
      await d.session('dev', (s) => s.update(theirs, { columns: ['id'], values: [2n] }, [{ column: 'name', type: { kind: 'text' }, value: 'By device' }]));
      const read = await d.readChanges([{ table: theirs, columns: ['name'], key: ['id'], filter: null }], 0, 10);
      expect(read.changes.map((c) => [c.key, c.origin, c.row])).toEqual([
        [[1n], null, ['By app']],
        [[2n], 'dev', ['By device']],
      ]);
      expect((await d.changedSince(0)).tables).toEqual([{ table: theirs, origins: expect.arrayContaining([null, 'dev']) }]);
      await d.removeTracking();
      expect(await objects(sql, user)).toEqual([]);
      await app.run(`UPDATE customers SET name = 'still works' WHERE id = 1`);
    } finally {
      await d.close();
    }
  });

  it('numbers changes in the order they become visible: a long transaction is never skipped, and never waited for', async () => {
    const { d, sql, settings } = await setUp();
    await d.installTracking(customers);
    const q = { table: customers, columns: ['id', 'name'], key: ['id'], filter: null };
    const slow = await openTransaction(settings.user, `UPDATE customers SET name = 'Slow' WHERE id = 1`);
    await sql.run(`UPDATE customers SET name = 'Fast' WHERE id = 2`);
    const started = Date.now();
    const first = await d.readChanges([q], 1, 10);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(first.changes.map((c) => c.row)).toEqual([[2n, 'Fast']]);
    await slow.commit();
    // Committed after the device read up to `first.cursor`: it gets a higher number.
    const second = await d.readChanges([q], first.cursor, 10);
    expect(second.changes.map((c) => c.row)).toEqual([[1n, 'Slow']]);
    expect(second.cursor).toBeGreaterThan(first.cursor);
  });

  it('reads a row another transaction changes as committed, without waiting', async () => {
    const { d, sql, settings } = await setUp();
    await d.installTracking(customers);
    await sql.run(`UPDATE customers SET name = 'One' WHERE id = 1`);
    await d.trackingStatus();
    const open = await openTransaction(settings.user, `UPDATE customers SET name = 'Two' WHERE id = 1`);
    const q = { table: customers, columns: ['id', 'name'], key: ['id'], filter: null };
    expect((await d.readChanges([q], 0, 10)).changes.map((c) => c.row)).toEqual([[1n, 'One']]);
    await sql.run(`UPDATE customers SET name = 'Other' WHERE id = 3`);
    await open.commit();
    // Both committed before sync-link numbered them: numbered together, in the order they were logged.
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

  it('records rows deleted by ON DELETE CASCADE, with the origin of the delete', async () => {
    const { d, app, sql } = await setUp();
    await d.installTracking(t('work_orders'));
    await d.installTracking(t('work_order_lines'));
    const [first, second] = await sql.column<string>('SELECT DISTINCT work_order_id FROM work_order_lines ORDER BY 1');
    expect(await app.run('DELETE FROM work_orders WHERE id = ?', first)).toBe(1);
    await sql.withOrigin('dev', async () => void (await sql.run('DELETE FROM work_orders WHERE id = ?', second)));
    await d.trackingStatus();
    const lines = await track(sql, 'work_order_lines');
    expect(lines.length).toBeGreaterThan(1);
    expect(new Set(lines.map((r) => `${r.work_order_id} ${r._sl_deleted} ${r._sl_origin}`))).toEqual(new Set([`${first} 1 null`, `${second} 1 dev`]));
    expect(lines.every((r) => r._sl_changed_at !== null)).toBe(true);
  });

  it('records many changes at once (numbered in chunks)', async () => {
    const { d, app, sql } = await setUp('CREATE TABLE numbers (n NUMBER(9) PRIMARY KEY, v NUMBER(9));');
    await d.installTracking(t('numbers'));
    await sql.exec('GRANT SELECT, INSERT, UPDATE, DELETE ON numbers TO PUBLIC');
    await app.exec('INSERT INTO numbers SELECT LEVEL - 1, 0 FROM dual CONNECT BY LEVEL <= 12000');
    await app.exec('UPDATE numbers SET v = 1 WHERE n < 10');
    expect((await d.trackingStatus()).version).toBe(1 + 12_000 + 10);
    expect(await sql.column(`SELECT COUNT(*) FROM ${sql.meta('_sl_track_numbers')}`)).toEqual([12_000]);
    const q = { table: t('numbers'), columns: ['n', 'v'], key: ['n'], filter: null };
    const last = await d.readChanges([q], 12_001, 100);
    expect(last.changes.map((c) => c.row).sort((a, b) => Number(a![0]) - Number(b![0]))).toEqual(Array.from({ length: 10 }, (_, i) => [i, 1]));
  });

  it('does not see TRUNCATE (it runs no triggers); repairing makes devices reload the table', async () => {
    const { d, sql } = await setUp('CREATE TABLE notes (id NUMBER(9) PRIMARY KEY); INSERT INTO notes VALUES (1); INSERT INTO notes VALUES (2);');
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

describe.skipIf(!server)('oracle tracking: damage and repair', () => {
  it('notices a missing, disabled or changed trigger and repairs it', async () => {
    const { d, sql } = await setUp();
    await d.installTracking(customers);
    const state = async () => (await d.trackingStatus()).tables[0]?.state;
    await sql.exec('DROP TRIGGER "_sl_trg_customers"');
    expect(await state()).toBe('triggers_missing');
    await d.installTracking(customers);
    expect(await state()).toBe('ok');
    await sql.exec('ALTER TRIGGER "_sl_trg_customers" DISABLE');
    expect(await state()).toBe('triggers_missing');
    await d.installTracking(customers);
    expect(await state()).toBe('ok');
    await sql.exec(`CREATE OR REPLACE TRIGGER "_sl_trg_customers" AFTER INSERT ON customers BEGIN NULL; END;`);
    expect(await state()).toBe('triggers_missing');
    await sql.run(`INSERT INTO customers (name, region_id) VALUES ('A', 1)`);
    await d.installTracking(customers);
    // Repaired: a version of its own, changes before are gone.
    expect((await d.trackingStatus()).tables[0]).toMatchObject({ state: 'ok', sinceVersion: 4 });
    expect(await track(sql, 'customers')).toEqual([]);
  });

  it('notices a rebuilt table, a changed primary key and a dropped table', async () => {
    const { d, sql } = await setUp('CREATE TABLE notes (id NUMBER(9) PRIMARY KEY, text CLOB); CREATE TABLE tags (id NUMBER(9) PRIMARY KEY); CREATE TABLE kinds (id NUMBER(9) PRIMARY KEY);');
    for (const name of ['notes', 'tags', 'kinds']) await d.installTracking(t(name));
    await sql.exec(`DROP TABLE notes PURGE; CREATE TABLE notes (code VARCHAR2(10) PRIMARY KEY, text CLOB); DROP TABLE tags PURGE; DROP TABLE kinds PURGE; CREATE TABLE kinds (id NUMBER(9) PRIMARY KEY);`);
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

describe.skipIf(!server)('oracle tracking: removing', () => {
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
    const first = (await (async () => (await d.installTracking(customers), d.trackingStatus()))()).installationId;
    await d.removeTracking();
    await d.installTracking(customers);
    expect((await d.trackingStatus()).installationId).not.toBe(first);
  });
});

describe.skipIf(!server)('oracle: reading changes for devices', () => {
  const inRegion = (region: number) => ({ sql: ['region_id = ', ''], params: [region] });

  it('reads changes with the current rows; rows gone or out of the filter have none', async () => {
    const { d, app } = await setUp();
    await d.installTracking(customers);
    await app.run(`UPDATE customers SET name = 'Miller & Sons' WHERE id = 1`);
    await app.run(`UPDATE customers SET region_id = 2 WHERE id = 2`);
    await app.run(`INSERT INTO customers (name, region_id) VALUES ('Brief', 1)`);
    await app.run(`DELETE FROM customers WHERE id = 4`);
    const q = { table: customers, columns: ['id', 'name', 'created_at', 'email'], key: ['id'], filter: inRegion(1) };
    expect(await d.readChanges([q], 0, 10)).toEqual({
      changes: [
        { table: 0, version: 2, origin: null, key: [1n], row: [1n, 'Miller & Sons', expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/), 'info@bakery-miller.example'] },
        { table: 0, version: 3, origin: null, key: [2n], row: null },
        { table: 0, version: 4, origin: null, key: [4n], row: null },
      ],
      cursor: 4,
      more: false,
    });
    expect(await d.readChanges([q], 4, 10)).toEqual({ changes: [], cursor: 4, more: false });
  });

  it('reads deleted rows as gone without a filter too, also by text keys', async () => {
    const { d, app } = await setUp();
    await d.installTracking(t('products'));
    await app.run(`INSERT INTO products (sku, name, price, stock) VALUES ('TMP-1', 'Temporary', 1, 1)`);
    await app.run(`DELETE FROM products WHERE sku = 'TMP-1'`);
    const q = { table: t('products'), columns: ['sku', 'price'], key: ['sku'], filter: null };
    expect((await d.readChanges([q], 0, 10)).changes.map((c) => [c.key, c.row])).toEqual([
      [['TMP-1'], null],
    ]);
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
    expect(changed.tables).toEqual([{ table: { schema: null, name: 'customers' }, origins: expect.arrayContaining([null, 'device-1']) }]);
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
