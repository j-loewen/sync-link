import { afterEach, describe, expect, it } from 'vitest';
import type { ProfileDto, ProfileTable, TrackingOverview } from '@sync-link/protocol';
import { createTestTarget, TEST_DB, type TestSql } from '../../../packages/dialects/test/targets';
import { client, makeApps } from './helpers';

/** The schema of the sample tables: PostgreSQL has them in public, SQLite has no schemas. */
const SCHEMA = TEST_DB === 'postgres' ? 'public' : TEST_DB === 'mssql' ? 'dbo' : null;
const ref = (name: string) => ({ schema: SCHEMA, name });

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function signedIn({ sample = true } = {}) {
  let env: Record<string, string> = {};
  let sql: TestSql | undefined;
  if (sample) {
    const target = await createTestTarget();
    cleanups.push(target.close);
    env = target.env;
    sql = target.sql;
  }
  const apps = await makeApps(env);
  cleanups.push(apps.close);
  const browser = client(apps.admin);
  await browser.setup();
  /** The target database as another application sees it. */
  const other = () => sql!;
  return { ...apps, browser, other };
}

const regions: ProfileTable = {
  schema: SCHEMA,
  name: 'regions',
  clientName: 'regions',
  direction: 'serverToClient',
  conflictPolicy: 'serverWins',
  filter: '',
  columns: [
    { name: 'id', clientName: 'id', mode: 'inherit', conflictPolicy: null },
    { name: 'name', clientName: 'name', mode: 'inherit', conflictPolicy: null },
  ],
  insertDefaults: {},
};

const state = (o: TrackingOverview, name: string) => o.tables.find((t) => t.name === name)?.state;

describe('change tracking', () => {
  it('lists every table, tracked or not', async () => {
    const { browser } = await signedIn();
    const res = await browser.get('/api/tracking');
    expect(res.statusCode).toBe(200);
    const overview = res.json() as TrackingOverview;
    expect(overview).toMatchObject({ installed: false, version: null, problem: null });
    expect(overview.tables.map((t) => [t.name, t.state, t.hasPrimaryKey])).toEqual([
      ['audit_log', 'not_tracked', false],
      ['customers', 'not_tracked', true],
      ['products', 'not_tracked', true],
      ['regions', 'not_tracked', true],
      ['technicians', 'not_tracked', true],
      ['work_order_lines', 'not_tracked', true],
      ['work_orders', 'not_tracked', true],
    ]);
  });

  it('installs, records changes of other applications, and repairs', async () => {
    const { browser, other } = await signedIn();
    const installed = (await browser.post('/api/tracking/install', { tables: [ref('regions'), ref('customers')] })).json() as TrackingOverview;
    // Each install takes a version (its sinceVersion).
    expect(installed).toMatchObject({ installed: true, version: 2 });
    expect(state(installed, 'regions')).toBe('ok');
    expect(state(installed, 'products')).toBe('not_tracked');

    const app = other();
    await app.run(`UPDATE regions SET name = 'Far North' WHERE id = 1`);
    const after = (await browser.get('/api/tracking')).json() as TrackingOverview;
    expect(after.version).toBe(3);
    expect(after.tables.find((t) => t.name === 'regions')?.lastChangeAt).not.toBeNull();

    const trigger = { postgres: 'DROP TRIGGER _sl_changes ON customers', mssql: 'DROP TRIGGER dbo._sl_trg_customers', oracle: 'DROP TRIGGER "_sl_trg_customers"' }[TEST_DB as string];
    await app.exec(trigger ?? 'DROP TRIGGER _sl_ins_customers');
    expect(state((await browser.get('/api/tracking')).json(), 'customers')).toBe('triggers_missing');
    const repaired = (await browser.post('/api/tracking/install', { tables: [ref('customers')] })).json() as TrackingOverview;
    expect(repaired.tables.find((t) => t.name === 'customers')).toMatchObject({ state: 'ok', sinceVersion: 4 });
  });

  it('explains tables it cannot track', async () => {
    const { browser } = await signedIn();
    expect((await browser.post('/api/tracking/install', { tables: [ref('audit_log')] })).json().error).toBe('no_primary_key');
    expect((await browser.post('/api/tracking/install', { tables: [ref('nope')] })).json().error).toBe('table_missing');
    expect((await browser.post('/api/tracking/install', { tables: [] })).statusCode).toBe(400);
  });

  it('does not stop tracking tables of profiles unless forced', async () => {
    const { browser } = await signedIn();
    const { id } = (await browser.post('/api/profiles', { name: 'Field service' })).json() as ProfileDto;
    await browser.put(`/api/profiles/${id}`, { name: 'Field service', tables: [regions] });
    const listed = (await browser.post('/api/tracking/install', { tables: [ref('regions'), ref('products')] })).json() as TrackingOverview;
    expect(listed.tables.find((t) => t.name === 'regions')?.profiles).toEqual([{ id, name: 'Field service' }]);

    const refused = await browser.post('/api/tracking/uninstall', { tables: [ref('regions')] });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: 'table_in_use', details: { tables: [{ name: 'regions', profiles: ['Field service'] }] } });
    expect((await browser.post('/api/tracking/remove-all', {})).json().error).toBe('table_in_use');

    expect(state((await browser.post('/api/tracking/uninstall', { tables: [ref('products')] })).json(), 'products')).toBe('not_tracked');
    expect(state((await browser.post('/api/tracking/uninstall', { tables: [ref('regions')], force: true })).json(), 'regions')).toBe('not_tracked');
  });

  it('removes everything', async () => {
    const { browser, other } = await signedIn();
    await browser.post('/api/tracking/install', { tables: [ref('regions')] });
    const removed = (await browser.post('/api/tracking/remove-all', {})).json() as TrackingOverview;
    expect(removed).toMatchObject({ installed: false });
    const left =
      TEST_DB === 'postgres'
        ? `SELECT (SELECT count(*) FROM pg_namespace WHERE nspname = 'sync_link') + (SELECT count(*) FROM pg_trigger WHERE tgname LIKE '\\_sl\\_%')`
        : TEST_DB === 'mysql'
          ? `SELECT (SELECT count(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE '!_sl!_%' ESCAPE '!') + (SELECT count(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE())`
          : TEST_DB === 'mssql'
            ? `SELECT (SELECT count(*) FROM sys.schemas WHERE name = 'sync_link') + (SELECT count(*) FROM sys.triggers WHERE name LIKE '[_]sl[_]%') + (SELECT count(*) FROM sys.objects WHERE name LIKE '[_]sl[_]%')`
            : TEST_DB === 'oracle'
              ? `SELECT count(*) FROM user_objects WHERE object_name LIKE '\\_sl\\_%' ESCAPE '\\'`
              : `SELECT count(*) FROM sqlite_master WHERE name LIKE '\\_sl\\_%' ESCAPE '\\'`;
    expect(await other().column(left)).toEqual([0]);
  });

  it('needs the database and the admin', async () => {
    const { browser, admin } = await signedIn({ sample: false });
    expect((await browser.get('/api/tracking')).statusCode).toBe(503);
    expect((await client(admin).get('/api/tracking')).statusCode).toBe(401);
    expect((await client(admin).post('/api/tracking/install', { tables: [{ name: 'x' }] })).statusCode).toBe(401);
  });
});
