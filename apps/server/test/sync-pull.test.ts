import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { parseFilter, sendsToClient, templateValues, toWire } from '@sync-link/core';
import type { DeviceDto, HandshakeResult, ProfileDto, ProfileTable, SyncUserDto, WireRow } from '@sync-link/protocol';
import { withOrigin } from '../../../packages/dialects/src/sqlite/tracking';
import { syncUsers } from '../src/db/schema';
import { latestVersion } from '../src/services/profiles';
import { FakeDevice, HandshakeRequired } from './fake-device';
import { client, deviceClient, makeApps } from './helpers';

const SAMPLE = fs.readFileSync(path.resolve(__dirname, '../../../samples/sample.sql'), 'utf8');

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const col = (name: string, extra: Partial<ProfileTable['columns'][number]> = {}) => ({
  name,
  clientName: name,
  mode: 'inherit' as const,
  conflictPolicy: null,
  ...extra,
});
const table = (name: string, columns: ProfileTable['columns'], extra: Partial<ProfileTable> = {}): ProfileTable => ({
  schema: null,
  name,
  clientName: name,
  direction: 'twoWay',
  conflictPolicy: 'serverWins',
  filter: '',
  columns,
  insertDefaults: {},
  ...extra,
});

const REGIONS = table('regions', [col('id'), col('name')], { direction: 'serverToClient' });
const CUSTOMERS = table('customers', [col('id'), col('name'), col('region_id'), col('email'), col('phone', { mode: 'clientOwned' }), col('created_at')], {
  filter: 'region_id = {{user.region_id}}',
});
const WORK_ORDERS = table(
  'work_orders',
  [col('id'), col('customer_id'), col('technician_id'), col('scheduled_on'), col('status'), col('notes', { clientName: 'note' }), col('updated_at')],
  { filter: 'customer_id IN (SELECT id FROM customers WHERE region_id = {{user.region_id}})' },
);
const PRODUCTS = table('products', [col('sku'), col('name'), col('price'), col('stock'), col('picture')], { direction: 'serverToClient' });
const LINES = table('work_order_lines', [col('work_order_id'), col('line_no'), col('sku'), col('quantity'), col('unit_price')], { direction: 'clientToServer' });
const TABLES = [REGIONS, CUSTOMERS, WORK_ORDERS, PRODUCTS, LINES];
const TRACKED = ['regions', 'customers', 'work_orders', 'products'];

/** Server with the sample database, tracking, a published profile and the user anna (region 1). */
async function world({ tables = TABLES, tracked = TRACKED } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-link-pull-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sample.db');
  const init = new Database(file);
  init.exec(SAMPLE);
  init.close();

  const apps = await makeApps({ DB_TYPE: 'sqlite', DB_FILE: file });
  cleanups.push(apps.close);
  const browser = client(apps.admin);
  await browser.setup();
  expect((await browser.put('/api/variables', [{ name: 'region_id', type: 'number' }])).statusCode).toBe(200);
  if (tracked.length > 0) expect((await browser.post('/api/tracking/install', { tables: tracked.map((name) => ({ name })) })).statusCode).toBe(200);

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
  const other = new Database(file);
  other.pragma('foreign_keys = ON');
  cleanups.push(() => {
    other.close();
  });

  const device = async (clientId = 'tablet-1', pageSize = 500) => {
    const http = deviceClient(apps.sync, clientId);
    expect((await http.login('anna')).statusCode).toBe(200);
    return new FakeDevice(http, pageSize);
  };

  /** What a device of anna must hold now: every pulled table, read directly from the database. */
  const expected = () => {
    const user = apps.db.select().from(syncUsers).where(eq(syncUsers.id, anna.id)).get()!;
    const version = user.profileId ? latestVersion(apps.db, user.profileId) : undefined;
    const values = templateValues({ user, device: null });
    const out: Record<string, WireRow[]> = {};
    const columns: Record<string, string[]> = {};
    for (const t of version?.schema.tables ?? []) {
      if (!sendsToClient(t.direction)) continue;
      const sent = t.columns.filter((c) => t.primaryKey.includes(c.name) || sendsToClient(c.direction));
      const f = parseFilter(t.filter);
      const where = t.filter === '' ? '' : ` WHERE ${f.sql.join('?')}`;
      const params = f.variables.map((n) => {
        const v = values[n] ?? null;
        return typeof v === 'boolean' ? Number(v) : v;
      });
      const rows = other
        .prepare(`SELECT ${sent.map((c) => `"${c.source}"`).join(', ')} FROM "${t.source.name}"${where}`)
        .raw()
        .safeIntegers()
        .all(...params) as unknown[][];
      const wire = rows.map((r) => Object.fromEntries(sent.map((c, i) => [c.name, toWire(c.type, r[i])])) as WireRow);
      const key = (row: WireRow) => JSON.stringify(t.primaryKey.map((k) => row[k]));
      out[t.name] = wire.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
      columns[t.name] = sent.map((c) => c.name);
    }
    return { rows: out, columns };
  };

  /** The device holds exactly the rows (and values) the database has for it. */
  const expectInSync = (d: FakeDevice) => {
    const { rows, columns } = expected();
    const actual = d.rows(columns);
    expect(Object.fromEntries(Object.keys(rows).map((t) => [t, actual[t]]))).toEqual(rows);
  };

  /** The database's change counter. */
  const version = async () => (await browser.get('/api/tracking')).json().version as number;

  return { ...apps, browser, profile, publish, anna, other, device, expected, expectInSync, version, file };
}

const names = (h: HandshakeResult) => [...h.resnapshot].sort();

describe('getting data: handshake, snapshot, pull', () => {
  it('gives a new device its schema and rows', async () => {
    const w = await world();
    const d = await w.device();
    const h = await d.sync();
    expect(h).toMatchObject({ profile: { name: 'Field service', version: 1 }, reset: false });
    expect(h.ops.map((o) => (o.op === 'createTable' ? o.table.name : o.op))).toEqual(['regions', 'customers', 'work_orders', 'products', 'work_order_lines']);
    // Tables sent to the client only (work_order_lines goes the other way).
    expect(names(h)).toEqual(['customers', 'products', 'regions', 'work_orders']);
    expect(Object.keys(h.tables).sort()).toEqual(['customers', 'products', 'regions', 'work_orders']);
    expect(h.cursor).toBe(await w.version());
    w.expectInSync(d);

    const rows = d.rows();
    // Only region 1; phone is the device's own column and never sent.
    expect(rows.customers?.map((c) => c.id)).toEqual([1, 2]);
    expect(rows.customers?.[0]).not.toHaveProperty('phone');
    expect(rows.products?.find((p) => p.sku === 'FLT-100')).toEqual({ sku: 'FLT-100', name: 'Air filter', price: '24.9', stock: 40, picture: null });
    expect(rows.work_orders).toEqual([
      {
        id: '6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11',
        customer_id: 1,
        technician_id: 1,
        scheduled_on: '2026-12-16',
        status: 'open',
        note: 'Oven ventilation',
        updated_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/),
      },
    ]);
    expect(rows.work_order_lines).toEqual([]);

    // Nothing new: an empty handshake and pull.
    const again = await d.sync();
    expect(again).toMatchObject({ reset: false, ops: [], resnapshot: [], cursor: h.cursor });

    // The admin sees where the device is.
    const [listed] = (await w.browser.get('/api/devices')).json() as DeviceDto[];
    expect(listed).toMatchObject({ synced: { profileId: w.profile.id, profileName: 'Field service', version: 1 }, lastSyncAt: expect.any(String) });
  });

  it('sends what other applications change, including rows entering and leaving the filter', async () => {
    const w = await world();
    const d = await w.device();
    const start = (await d.sync()).cursor;

    w.other.exec(`
      INSERT INTO customers (id, name, region_id) VALUES (10, 'New North', 1), (11, 'New South', 2), (12, 'Moves north', 2);
      UPDATE customers SET name = 'Bakery Miller & Sons' WHERE id = 1;
      UPDATE customers SET region_id = 2 WHERE id = 2;
      UPDATE customers SET region_id = 1 WHERE id = 12;
      UPDATE customers SET email = 'x@example.com' WHERE id = 3;
      DELETE FROM work_orders WHERE id = '6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11';
      INSERT INTO work_orders (id, customer_id, status) VALUES ('B3D9A4C2-0000-4000-8000-00000000000A', 10, 'open');
      UPDATE products SET price = 26.5, stock = stock - 2 WHERE sku = 'FLT-100';
      INSERT INTO regions (id, name) VALUES (3, 'East');
    `);
    const h = await d.sync();
    expect(h).toMatchObject({ ops: [], resnapshot: [], cursor: start });
    expect(d.cursor).toBe(await w.version());
    w.expectInSync(d);
    const rows = d.rows();
    expect(rows.customers?.map((c) => [c.id, c.name]).sort((x, y) => Number(x[0]) - Number(y[0]))).toEqual([
      [1, 'Bakery Miller & Sons'],
      [10, 'New North'],
      [12, 'Moves north'],
    ]);
    expect(rows.work_orders?.map((o) => o.id)).toEqual(['b3d9a4c2-0000-4000-8000-00000000000a']);
    expect(rows.products?.find((p) => p.sku === 'FLT-100')).toMatchObject({ price: '26.5', stock: 38 });

    // Pulled once: the next pull is empty.
    const cursor = d.cursor;
    const next = await d.pullPage();
    expect(next).toEqual({ changes: [], cursor, more: false });
  });

  it('loads a table again when its filter values, columns or tracking change', async () => {
    const w = await world();
    const d = await w.device();
    await d.sync();

    // Another region for anna: her customers and work orders change, the rest stays.
    await w.browser.patch(`/api/users/${w.anna.id}`, { variables: { region_id: 2 } });
    let h = await d.sync();
    expect(names(h)).toEqual(['customers', 'work_orders']);
    w.expectInSync(d);
    expect(d.rows().customers?.map((c) => c.id)).toEqual([3]);

    // Version 2: a column renamed on the device (no reload), a new table (loaded), a column added (reloaded).
    const v2 = await w.publish([
      REGIONS,
      { ...CUSTOMERS, columns: CUSTOMERS.columns.map((c) => (c.name === 'email' ? { ...c, clientName: 'mail' } : c)) },
      WORK_ORDERS,
      PRODUCTS,
      LINES,
      table('technicians', [col('id'), col('login'), col('full_name'), col('region_id')], { direction: 'serverToClient' }),
    ]);
    expect(v2.version).toBe(2);
    await w.browser.post('/api/tracking/install', { tables: [{ name: 'technicians' }] });
    h = await d.sync();
    expect(h.ops).toEqual(expect.arrayContaining([{ op: 'renameColumn', table: 'customers', column: 'email', to: 'mail' }]));
    expect(names(h)).toEqual(['technicians']);
    expect(d.ref).toEqual({ profileId: w.profile.id, version: 2 });
    w.expectInSync(d);
    expect(d.rows().customers?.[0]).toMatchObject({ id: 3, mail: 'desk@sonnenhof.example' });

    // Tracking repaired: changes recorded before are gone, so the table is loaded again.
    await w.browser.post('/api/tracking/install', { tables: [{ name: 'customers' }] });
    h = await d.sync();
    expect(names(h)).toEqual(['customers']);
    w.expectInSync(d);

    // Tracking removed and installed again: another installation, everything again from its start.
    w.other.exec(`UPDATE regions SET name = 'Far North' WHERE id = 1`);
    await w.browser.post('/api/tracking/remove-all', { force: true });
    await w.browser.post('/api/tracking/install', { tables: TRACKED.concat('technicians').map((name) => ({ name })) });
    h = await d.sync();
    expect(h.reset).toBe(false);
    expect(names(h)).toEqual(['customers', 'products', 'regions', 'technicians', 'work_orders']);
    expect(h.cursor).toBe(await w.version());
    w.expectInSync(d);
  });

  it('pages snapshots and pulls, also with keys the wire changes (upper-case guids)', async () => {
    const w = await world();
    const insert = w.other.prepare(`INSERT INTO work_orders (id, customer_id, status, notes) VALUES (?, ?, 'open', ?)`);
    for (let i = 0; i < 9; i++) insert.run(`C0FFEE00-0000-4000-8000-${String(i).padStart(12, '0')}`, 1 + (i % 2), `order ${i}`);
    const d = await w.device('tablet-1', 2);
    await d.sync();
    w.expectInSync(d);
    expect(d.rows().work_orders).toHaveLength(10);

    const update = w.other.prepare(`UPDATE work_orders SET status = ? WHERE id = ?`);
    for (let i = 0; i < 9; i++) update.run(`step ${i}`, `C0FFEE00-0000-4000-8000-${String(i).padStart(12, '0')}`);
    await d.handshake();
    let pages = 0;
    while ((await d.pullPage()).more) pages++;
    expect(pages).toBeGreaterThanOrEqual(4);
    w.expectInSync(d);
  });

  it('resumes after an interrupted snapshot or pull', async () => {
    const w = await world();
    w.other.exec(`INSERT INTO customers (id, name, region_id) VALUES (20, 'a', 1), (21, 'b', 1), (22, 'c', 1), (23, 'd', 1)`);
    const d = await w.device('tablet-1', 2);
    const h = await d.handshake();
    // The connection breaks after the first page of customers.
    expect(await d.snapshot('customers', { pages: 1 })).toBe(false);
    expect(d.hashes).not.toHaveProperty('customers');

    // The next sync loads it (and the tables never started) again.
    const again = await d.sync();
    expect(names(again)).toEqual(names(h));
    w.expectInSync(d);

    // Ten changes; the device stores one page of them, then stops.
    for (let i = 0; i < 10; i++) w.other.prepare('UPDATE customers SET email = ? WHERE id = ?').run(`v${i}@example.com`, 20 + (i % 4));
    await d.handshake();
    const first = await d.pullPage();
    expect(first.more).toBe(true);
    const stored = d.cursor;
    const resumed = await d.sync();
    expect(resumed).toMatchObject({ resnapshot: [], cursor: stored });
    w.expectInSync(d);
  });

  it('asks for a new handshake when something changed since the last one', async () => {
    const w = await world();
    const d = await w.device();
    await d.sync();

    await w.browser.patch(`/api/users/${w.anna.id}`, { variables: { region_id: 2 } });
    await expect(d.snapshot('customers')).rejects.toThrow(HandshakeRequired);
    await expect(d.pullPage()).rejects.toThrow(HandshakeRequired);
    await d.sync();
    w.expectInSync(d);

    await w.publish([REGIONS, CUSTOMERS]);
    await expect(d.pullPage()).rejects.toThrow(HandshakeRequired);
    const h = await d.sync();
    expect(h.ops).toEqual([
      { op: 'dropTable', table: 'work_orders' },
      { op: 'dropTable', table: 'products' },
      { op: 'dropTable', table: 'work_order_lines' },
    ]);
    expect([...d.data.keys()].sort()).toEqual(['customers', 'regions']);
    w.expectInSync(d);

    // A cursor the database never reached (it was restored from a backup): pull refuses, the handshake reloads.
    d.cursor = 1000;
    await expect(d.pullPage()).rejects.toThrow(HandshakeRequired);
    const reload = await d.sync();
    expect(names(reload)).toEqual(['customers', 'regions']);
    expect(reload.cursor).toBe(await w.version());
    w.expectInSync(d);
  });

  it('does not send a device its own changes', async () => {
    const w = await world();
    const mine = await w.device('tablet-1');
    const other = await w.device('tablet-2');
    await mine.sync();
    await other.sync();
    const { device } = (await mine.http.get('/sync/v1/me')).json() as { device: { id: string } };

    // A write through sync-link for tablet-1 (what a push will do).
    withOrigin(w.other, device.id, () => w.other.prepare(`UPDATE customers SET name = 'Pushed' WHERE id = 1`).run());
    mine.data.get('customers')!.get('[1]')!.name = 'Pushed';
    const cursor = mine.cursor;
    const page = await mine.pullPage();
    expect(page.changes).toEqual([]);
    expect(page.cursor).toBeGreaterThan(cursor!);
    w.expectInSync(mine);
    // Every other device gets it.
    expect((await other.pullPage()).changes).toEqual([{ table: 'customers', op: 'upsert', row: expect.objectContaining({ id: 1, name: 'Pushed' }) }]);

    // Changed by someone else afterwards: tablet-1 gets the row again.
    w.other.exec(`UPDATE customers SET email = 'later@example.com' WHERE id = 1`);
    expect((await mine.pullPage()).changes).toEqual([{ table: 'customers', op: 'upsert', row: expect.objectContaining({ name: 'Pushed', email: 'later@example.com' }) }]);
  });

  it('follows the profile: none, another one, removed', async () => {
    const w = await world();
    const d = await w.device();
    await w.browser.patch(`/api/users/${w.anna.id}`, { profileId: null });
    let h = await d.sync();
    expect(h).toMatchObject({ profile: null, reset: false, ops: [], resnapshot: [], tables: {}, installationId: null, cursor: 0 });
    expect(d.data.size).toBe(0);
    expect((await d.http.post('/sync/v1/snapshot', { token: d.token, table: 'customers' })).json()).toMatchObject({ error: 'unknown_table' });

    await w.browser.patch(`/api/users/${w.anna.id}`, { profileId: w.profile.id });
    h = await d.sync();
    expect(h).toMatchObject({ reset: false, profile: { version: 1 } });
    w.expectInSync(d);

    // Another profile: the device drops everything and starts from that one.
    const other = (await w.browser.post('/api/profiles', { name: 'Other' })).json() as ProfileDto;
    await w.publish([PRODUCTS], other.id);
    await w.browser.patch(`/api/users/${w.anna.id}`, { profileId: other.id });
    h = await d.sync();
    expect(h).toMatchObject({ reset: true, profile: { id: other.id, version: 1 }, resnapshot: ['products'] });
    expect(h.ops).toEqual([expect.objectContaining({ op: 'createTable' })]);
    expect([...d.data.keys()]).toEqual(['products']);
    w.expectInSync(d);

    // The profile deleted: the user has none, the device drops its tables.
    expect((await w.browser.delete(`/api/profiles/${other.id}`)).statusCode).toBe(204);
    h = await d.sync();
    expect(h).toMatchObject({ reset: true, profile: null });
    expect(d.data.size).toBe(0);
    expect(d.ref).toBeNull();
  });

  it('serves data routes only on the sync port, to signed-in devices, for valid requests', async () => {
    const w = await world();
    for (const url of ['/sync/v1/handshake', '/sync/v1/snapshot', '/sync/v1/pull']) {
      expect((await w.admin.inject({ method: 'POST', url, payload: {} })).statusCode).toBe(404);
      expect((await w.sync.inject({ method: 'POST', url, payload: {} })).statusCode).toBe(401);
    }
    const d = await w.device();
    const post = (url: string, body: unknown) => d.http.post(url, body);
    expect((await post('/sync/v1/handshake', {})).statusCode).toBe(400);
    expect((await post('/sync/v1/handshake', { protocolVersion: 99 })).json()).toMatchObject({ error: 'protocol_unsupported', details: { supported: [1] } });
    const h = await d.handshake();
    expect((await post('/sync/v1/snapshot', { token: h.token, table: 'work_order_lines' })).json()).toMatchObject({ error: 'unknown_table' });
    expect((await post('/sync/v1/snapshot', { token: h.token, table: 'customers', after: 'garbage' })).json()).toMatchObject({ error: 'bad_request' });
    expect((await post('/sync/v1/snapshot', { token: 'old', table: 'customers' })).statusCode).toBe(409);
    expect((await post('/sync/v1/pull', { token: h.token, cursor: -1 })).statusCode).toBe(400);

    // A published table the database no longer has: the server's problem, the device retries later.
    w.other.exec('PRAGMA foreign_keys = OFF; DROP TABLE work_order_lines; DROP TABLE work_orders;');
    const broken = await post('/sync/v1/snapshot', { token: h.token, table: 'work_orders' });
    expect(broken.statusCode).toBe(503);
    expect(broken.json()).toMatchObject({ error: 'profile_broken' });

    // A blocked device stops at once.
    const [listed] = (await w.browser.get('/api/devices')).json() as DeviceDto[];
    await w.browser.patch(`/api/devices/${listed!.id}`, { blocked: true });
    expect((await post('/sync/v1/pull', { token: h.token, cursor: 0 })).statusCode).toBe(403);
  });

  it('works without change tracking (snapshots only) and picks it up once installed', async () => {
    const w = await world({ tracked: [] });
    const d = await w.device();
    let h = await d.sync();
    expect(h).toMatchObject({ installationId: null, cursor: 0 });
    w.expectInSync(d);

    await w.browser.post('/api/tracking/install', { tables: TRACKED.map((name) => ({ name })) });
    w.other.exec(`UPDATE customers SET name = 'After install' WHERE id = 1`);
    h = await d.sync();
    expect(h.installationId).not.toBeNull();
    expect(names(h)).toEqual(['customers', 'products', 'regions', 'work_orders']);
    w.expectInSync(d);
  });
});

describe('getting data: randomized', () => {
  it('keeps devices equal to the database through random writes, syncs and interruptions', async () => {
    const w = await world();
    let seed = 20261215;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
    const devices = [await w.device('tablet-1', 3), await w.device('tablet-2', 500), await w.device('phone-1', 1)];
    let nextCustomer = 100;
    let nextOrder = 0;
    const customers = () => (w.other.prepare('SELECT id FROM customers').pluck().all() as number[]).filter((id) => id >= 100);

    for (let step = 0; step < 250; step++) {
      const r = random();
      if (r < 0.55) {
        // Another application writes. Only customers without work orders change region: a work
        // order's filter depends on its customer, which is not recorded as a change of the order.
        const own = customers();
        const write = pick([
          () => w.other.prepare('INSERT INTO customers (id, name, region_id) VALUES (?, ?, ?)').run(nextCustomer++, `c${step}`, pick([1, 2])),
          () => own.length && w.other.prepare('UPDATE customers SET name = ?, region_id = ? WHERE id = ?').run(`n${step}`, pick([1, 2]), pick(own)),
          () => own.length && w.other.prepare('DELETE FROM customers WHERE id = ?').run(pick(own)),
          () => w.other.prepare('UPDATE customers SET email = ? WHERE id = ?').run(`e${step}@example.com`, pick([1, 2, 3])),
          () => w.other.prepare('UPDATE products SET stock = stock + 1, price = ? WHERE sku = ?').run(Math.round(random() * 10000) / 100, pick(['FLT-100', 'VLV-220', 'SRV-HR'])),
          () =>
            w.other
              .prepare(`INSERT INTO work_orders (id, customer_id, status) VALUES (?, ?, 'open')`)
              .run(`D00D0000-0000-4000-8000-${String(nextOrder++).padStart(12, '0')}`, pick([1, 2, 3])),
          () => w.other.prepare(`UPDATE work_orders SET status = ?, notes = ? WHERE id IN (SELECT id FROM work_orders ORDER BY random() LIMIT 1)`).run(`s${step}`, `n${step}`),
          () => w.other.prepare(`DELETE FROM work_orders WHERE id IN (SELECT id FROM work_orders WHERE id LIKE 'D00D%' ORDER BY random() LIMIT 1)`).run(),
        ]);
        write();
      } else if (r < 0.6) {
        await w.browser.patch(`/api/users/${w.anna.id}`, { variables: { region_id: pick([1, 2]) } });
      } else if (r < 0.75) {
        // A device starts a sync and loses the connection somewhere.
        const d = pick(devices);
        try {
          const h = await d.handshake();
          const table = h.resnapshot[0];
          if (table && random() < 0.5) await d.snapshot(table, { pages: 1 });
          else if (h.resnapshot.length === 0) await d.pullPage();
        } catch (err) {
          if (!(err instanceof HandshakeRequired)) throw err;
        }
      } else {
        const d = pick(devices);
        await d.sync();
        w.expectInSync(d);
      }
    }
    for (const d of devices) {
      await d.sync();
      w.expectInSync(d);
    }
  });
});
