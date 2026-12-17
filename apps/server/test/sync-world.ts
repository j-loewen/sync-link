/** The test world of the sync tests: the sample database, a published profile, anna and her devices. */
import { eq } from 'drizzle-orm';
import { afterEach, expect } from 'vitest';
import { parseFilter, sendsToClient, templateValues, toWire } from '@sync-link/core';
import type { ProfileDto, ProfileTable, SyncUserDto, WireRow } from '@sync-link/protocol';
import { syncUsers } from '../src/db/schema';
import { latestVersion } from '../src/services/profiles';
import type { LiveOptions } from '../src/live/hub';
import { FakeDevice } from './fake-device';
import { client, deviceClient, makeApps } from './helpers';
import { createTestTarget, TEST_DB, type TestDbType } from '../../../packages/dialects/test/targets';

/** The schema of the sample tables as the dialect names it: public, dbo; none in SQLite and MySQL, nor in Oracle (the connecting user's own). */
export const SCHEMA: string | null = TEST_DB === 'postgres' ? 'public' : TEST_DB === 'mssql' ? 'dbo' : null;
export { TEST_DB, type TestDbType };
/** A date as the column scheduled_on takes it: Oracle's DATE has a time (sync type datetime). */
export const day = (date: string) => (TEST_DB === 'oracle' ? `${date}T00:00:00` : date);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

export const col = (name: string, extra: Partial<ProfileTable['columns'][number]> = {}) => ({
  name,
  clientName: name,
  mode: 'inherit' as const,
  conflictPolicy: null,
  ...extra,
});
export const table = (name: string, columns: ProfileTable['columns'], extra: Partial<ProfileTable> = {}): ProfileTable => ({
  schema: SCHEMA,
  name,
  clientName: name,
  direction: 'twoWay',
  conflictPolicy: 'serverWins',
  filter: '',
  columns,
  insertDefaults: {},
  ...extra,
});

export const REGIONS = table('regions', [col('id'), col('name')], { direction: 'serverToClient' });
export const CUSTOMERS = table('customers', [col('id'), col('name'), col('region_id'), col('email'), col('phone', { mode: 'clientOwned' }), col('created_at')], {
  filter: 'region_id = {{user.region_id}}',
});
export const WORK_ORDERS = table(
  'work_orders',
  [col('id'), col('customer_id'), col('technician_id'), col('scheduled_on'), col('status'), col('notes', { clientName: 'note' }), col('updated_at')],
  { filter: 'customer_id IN (SELECT id FROM customers WHERE region_id = {{user.region_id}})' },
);
export const PRODUCTS = table('products', [col('sku'), col('name'), col('price'), col('stock'), col('picture')], { direction: 'serverToClient' });
export const LINES = table('work_order_lines', [col('work_order_id'), col('line_no'), col('sku'), col('quantity'), col('unit_price')], { direction: 'clientToServer' });
export const TABLES = [REGIONS, CUSTOMERS, WORK_ORDERS, PRODUCTS, LINES];
export const TRACKED = ['regions', 'customers', 'work_orders', 'products'];

export type World = Awaited<ReturnType<typeof world>>;

/**
 * Server with the sample database (TEST_DB: sqlite, postgres, mysql, mssql or oracle), tracking, a published profile
 * and the user anna (region 1).
 */
export async function world({ tables = TABLES, tracked = TRACKED, env = {} as Record<string, string>, live = {} as Partial<LiveOptions>, extraSql = '' } = {}) {
  const target = await createTestTarget({ extraSql });
  cleanups.push(target.close);
  const apps = await makeApps({ ...target.env, ...env }, live);
  cleanups.push(apps.close);
  const browser = client(apps.admin);
  await browser.setup();
  expect((await browser.put('/api/variables', [{ name: 'region_id', type: 'number' }])).statusCode).toBe(200);
  if (tracked.length > 0) expect((await browser.post('/api/tracking/install', { tables: tracked.map((name) => ({ schema: SCHEMA, name })) })).statusCode).toBe(200);

  const profile = (await browser.post('/api/profiles', { name: 'Field service' })).json() as ProfileDto;
  const publish = async (list: ProfileTable[], profileId = profile.id) => {
    expect((await browser.put(`/api/profiles/${profileId}`, { name: profileId === profile.id ? 'Field service' : 'Other', description: '', tables: list })).statusCode).toBe(200);
    const res = await browser.post(`/api/profiles/${profileId}/publish`, {});
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as { version: number };
  };
  await publish(tables);
  const anna = (await browser.post('/api/users', { username: 'anna', password: 'password123', variables: { region_id: 1 }, profileId: profile.id })).json() as SyncUserDto;

  /** The target database as another application sees it. */
  const other = target.sql;

  const device = async (clientId = 'tablet-1', pageSize = 500, batchSize = 100) => {
    const http = deviceClient(apps.sync, clientId);
    expect((await http.login('anna')).statusCode).toBe(200);
    return new FakeDevice(http, pageSize, batchSize);
  };

  /** What a device of anna must hold now: every pulled table, read directly from the database. */
  const expected = async () => {
    const user = apps.db.select().from(syncUsers).where(eq(syncUsers.id, anna.id)).get()!;
    const version = user.profileId ? latestVersion(apps.db, user.profileId) : undefined;
    const values = templateValues({ user, device: null });
    const out: Record<string, WireRow[]> = {};
    const columns: Record<string, string[]> = {};
    for (const t of version?.schema.tables ?? []) {
      if (!sendsToClient(t.direction)) continue;
      const sent = t.columns.filter((c) => t.primaryKey.includes(c.name) || sendsToClient(c.direction));
      const f = parseFilter(t.filter);
      const conditions = [...(t.filter === '' ? [] : [`(${f.sql.join('?')})`]), ...(t.softDelete ? [`("${t.softDelete.column}" IS NULL OR "${t.softDelete.column}" <> ?)`] : [])];
      const where = conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`;
      const params = [...f.variables.map((n) => values[n] ?? null), ...(t.softDelete ? [t.softDelete.value] : [])];
      const from = t.source.schema ? `"${t.source.schema}"."${t.source.name}"` : `"${t.source.name}"`;
      const rows = await other.raw(`SELECT ${sent.map((c) => `"${c.source}"`).join(', ')} FROM ${from}${where}`, ...params);
      const wire = rows.map((r) => Object.fromEntries(sent.map((c, i) => [c.name, toWire(c.type, r[i])])) as WireRow);
      const key = (row: WireRow) => JSON.stringify(t.primaryKey.map((k) => row[k]));
      out[t.name] = wire.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
      columns[t.name] = sent.map((c) => c.name);
    }
    return { rows: out, columns };
  };

  /** The device holds exactly the rows (and values) the database has for it. */
  const expectInSync = async (d: FakeDevice) => {
    const { rows, columns } = await expected();
    const actual = d.rows(columns);
    expect(Object.fromEntries(Object.keys(rows).map((t) => [t, actual[t]]))).toEqual(rows);
  };

  /** The database's change counter. */
  const version = async () => (await browser.get('/api/tracking')).json().version as number;

  return { ...apps, browser, profile, publish, anna, other, target, device, expected, expectInSync, version };
}
