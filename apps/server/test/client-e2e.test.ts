/**
 * The TypeScript client (clients/core) against the real server, over a network that can fail:
 * offline edits, lost requests and responses, conflicts, schema versions, signing out. Runs with
 * the SQLite store and with the memory store.
 */
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { httpTransport, liveSocket, MemoryStore, SyncClient, SyncError, type ClientEvent, type ClientStore, type Transport } from '@sync-link/client-core';
import { SqliteStore } from '@sync-link/client-node-sqlite';
import { CordovaSqliteStore } from '@sync-link/client-cordova';
import { fakeCordovaStore } from '@sync-link/client-cordova/testing';
import { runCli } from '@sync-link/demo-cli';
import type { DeviceDto, WireRow } from '@sync-link/protocol';
import { col, CUSTOMERS, day, LINES, PRODUCTS, REGIONS, SCHEMA, table, TEST_DB, world, WORK_ORDERS, type World } from './sync-world';

const OVEN = '6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11';

/** The sync port in memory; `fail` loses the next request to a path before or after the server handled it. */
class FlakyNet implements Transport {
  private failures: { path: string; when: 'request' | 'response'; skip: number }[] = [];
  private hooks: { path: string; run: () => Promise<void> }[] = [];
  readonly calls: string[] = [];

  constructor(private readonly app: FastifyInstance) {}

  /** The `skip + 1`th request to `path` from now is lost. */
  fail(path: string, when: 'request' | 'response', skip = 0) {
    this.failures.push({ path, when, skip });
  }

  /** Runs `run` before the next request to `path` is sent. */
  before(path: string, run: () => Promise<void>) {
    this.hooks.push({ path, run });
  }

  async request(method: 'GET' | 'POST', path: string, body: unknown, token: string | null) {
    this.calls.push(path);
    const hook = this.hooks.findIndex((h) => h.path === path);
    if (hook >= 0) await this.hooks.splice(hook, 1)[0]!.run();
    const i = this.failures.findIndex((f) => f.path === path);
    const failure = i >= 0 && this.failures[i]!.skip-- === 0 ? this.failures.splice(i, 1)[0] : undefined;
    if (failure?.when === 'request') throw new Error('connection reset');
    const res = await this.app.inject({ method, url: path, payload: body as object, headers: token ? { authorization: `Bearer ${token}` } : {} });
    if (failure?.when === 'response') throw new Error('connection reset');
    return { status: res.statusCode, body: res.body ? (JSON.parse(res.body) as unknown) : null };
  }
}

const STORES: [string, () => ClientStore | Promise<ClientStore>][] = [
  ['sqlite', () => new SqliteStore(':memory:')],
  ['memory', () => new MemoryStore()],
  // cordova-sqlite-storage's own JavaScript on a fake native side (SQLite in memory).
  ['cordova', async () => (await fakeCordovaStore()).store],
];

const order = (rows: WireRow[], key: string[]) => {
  const k = (r: WireRow) => JSON.stringify(key.map((n) => r[n]));
  return [...rows].sort((a, b) => (k(a) < k(b) ? -1 : k(a) > k(b) ? 1 : 0));
};

describe.each(STORES)('client with the %s store', (_name, makeStore) => {
  async function device(w: World, { pageSize = 500, batchSize = 100, username = 'anna' } = {}) {
    const net = new FlakyNet(w.sync);
    const store = await makeStore();
    const client = await SyncClient.open({ store, transport: net, deviceName: 'Test tablet', platform: 'test', pageSize, batchSize });
    await client.login(username, 'password123');
    return { client, net, store };
  }

  /** The client holds exactly the rows (and values) the database has for it. */
  async function expectInSync(w: World, client: SyncClient) {
    const { rows, columns } = (await w.expected());
    for (const [name, expected] of Object.entries(rows)) {
      const t = client.schema.tables.find((s) => s.name === name)!;
      const actual = (await client.rows(name)).map((r) => Object.fromEntries(columns[name]!.map((c) => [c, r[c] ?? null])));
      expect(order(actual, t.primaryKey), name).toEqual(order(expected, t.primaryKey));
    }
  }

  it('loads its tables and follows the database', async () => {
    const w = await world();
    const { client, store } = await device(w, { pageSize: 2 });
    const report = await client.sync();
    expect(report.loaded).toEqual(['regions', 'customers', 'work_orders', 'products']);
    expect(client.schema.tables.map((t) => t.name)).toEqual(['regions', 'customers', 'work_orders', 'products', 'work_order_lines']);
    expect(client.schema.tables.find((t) => t.name === 'work_orders')?.foreignKeys).toEqual([{ columns: ['customer_id'], refTable: 'customers', refColumns: ['id'] }]);
    await expectInSync(w, client);
    if (store instanceof SqliteStore) {
      // Ordinary tables the app can read with SQL.
      expect(store.db.prepare('SELECT name FROM customers ORDER BY id').pluck().all()).toEqual(['Bakery Miller', 'Garage Schmidt']);
      expect(store.db.prepare('SELECT count(*) FROM work_order_lines').pluck().get()).toBe(0);
    }
    if (store instanceof CordovaSqliteStore) {
      expect(await store.query('SELECT name FROM customers ORDER BY id')).toEqual([{ name: 'Bakery Miller' }, { name: 'Garage Schmidt' }]);
    }

    // Another application writes; a customer moves to another region (leaves the device's rows).
    await w.other.exec(`UPDATE customers SET email = 'new@bakery.example' WHERE id = 1;
      INSERT INTO customers (name, region_id) VALUES ('Corner Shop', 1);
      UPDATE customers SET region_id = 2 WHERE id = 2;
      UPDATE products SET price = '19.99', stock = 3 WHERE sku = 'FLT-100';`);
    const next = await client.sync();
    expect(next.loaded).toEqual([]);
    expect(next.pulled).toBeGreaterThan(0);
    expect(next.changedTables).toContain('customers');
    await expectInSync(w, client);
    expect(await client.get('customers', { id: 2 })).toBeNull();
    expect(await client.get('products', { sku: 'FLT-100' })).toMatchObject({ price: '19.99', stock: 3 });
  });

  it('sends offline edits; rows and references get their final keys', async () => {
    const w = await world();
    const { client, net } = await device(w, { batchSize: 1 });
    await client.sync();

    const customer = await client.insert('customers', { name: 'Fresh', region_id: 1, email: 'f@example.com', phone: '555' });
    expect(customer.id).toBe(-1);
    const id = '11111111-2222-4333-8444-555555555555';
    await client.insert('work_orders', { id, customer_id: -1, technician_id: null, scheduled_on: day('2026-12-20'), status: 'open', note: 'New', updated_at: '2026-12-15T08:00:00' });
    await client.insert('work_order_lines', { work_order_id: id, line_no: 1, sku: 'FLT-100', quantity: 2, unit_price: '12.5' });
    await client.update('customers', { id: 1 }, { name: 'Bakery M.' });
    await client.delete('work_orders', { id: OVEN });
    expect(await client.pendingChanges()).toBe(5);

    // The connection breaks after the first batch: the customer has its key, the order refers to it.
    net.fail('/sync/v1/push', 'request', 1);
    await expect(client.sync()).rejects.toMatchObject({ code: 'offline' });
    expect(await client.get('customers', { id: -1 })).toBeNull();
    expect(await client.get('customers', { id: 4 })).toMatchObject({ name: 'Fresh', phone: '555' });
    expect(await client.get('work_orders', { id })).toMatchObject({ customer_id: 4 });
    expect(await client.pendingChanges()).toBe(4);

    const report = await client.sync();
    expect(report.pushed).toBe(4);
    expect(report.outcomes).toEqual([]);
    expect(await client.pendingChanges()).toBe(0);
    expect(await w.other.get('SELECT id, name, phone FROM customers WHERE id = 4')).toEqual({ id: 4, name: 'Fresh', phone: '555' });
    expect(await w.other.get('SELECT customer_id FROM work_orders WHERE id = ?', id)).toEqual({ customer_id: 4 });
    expect(await w.other.get('SELECT quantity FROM work_order_lines WHERE work_order_id = ?', id)).toEqual({ quantity: 2 });
    expect(await w.other.get('SELECT count(*) AS n FROM work_orders WHERE id = ?', OVEN)).toEqual({ n: 0 });
    await expectInSync(w, client);

    // The next temporary key is new: the server remembers -1.
    expect((await client.insert('customers', { name: 'Second', region_id: 1 })).id).toBe(-2);
    await client.sync();
    expect(await w.other.get("SELECT id FROM customers WHERE name = 'Second'")).toEqual({ id: 5 });
  });

  it('applies a batch once when its response is lost, and continues interrupted loads', async () => {
    const w = await world();
    const { client, net } = await device(w, { pageSize: 1 });
    net.fail('/sync/v1/snapshot', 'response', 2);
    await expect(client.sync()).rejects.toBeInstanceOf(SyncError);
    await client.sync();
    await expectInSync(w, client);

    await client.insert('customers', { name: 'Once', region_id: 1 });
    await client.update('customers', { id: 1 }, { email: 'twice@example.com' });
    net.fail('/sync/v1/push', 'response');
    await expect(client.sync()).rejects.toMatchObject({ code: 'offline', temporary: true });
    expect(await w.other.get("SELECT count(*) AS n FROM customers WHERE name = 'Once'")).toEqual({ n: 1 });
    expect(await client.pendingChanges()).toBe(2);

    await w.other.exec("UPDATE regions SET name = 'North' WHERE id = 1; UPDATE customers SET phone = '1' WHERE id = 1;");
    net.fail('/sync/v1/pull', 'response');
    await expect(client.sync()).rejects.toMatchObject({ code: 'offline' });
    expect(await client.pendingChanges()).toBe(0);
    await client.sync();
    expect(await w.other.get("SELECT count(*) AS n FROM customers WHERE name = 'Once'")).toEqual({ n: 1 });
    await expectInSync(w, client);
  });

  it('follows filters that depend on other tables, through interruptions', async () => {
    const w = await world();
    for (let i = 0; i < 6; i++) await w.other.run("INSERT INTO work_orders (id, customer_id, status) VALUES (?, 3, 'open')", `D00D0000-0000-4000-8000-00000000000${i}`);
    const { client, net } = await device(w, { pageSize: 2 });
    await client.sync();
    await expectInSync(w, client);
    const keyRequests = () => net.calls.filter((c) => c === '/sync/v1/keys').length;
    const before = keyRequests();
    expect((await client.sync()).changedTables).toEqual([]);
    expect(keyRequests()).toBe(before);

    // The orders stay as they are, their customers change region.
    await w.other.exec('UPDATE customers SET region_id = 2 WHERE id = 1; UPDATE customers SET region_id = 1 WHERE id = 3;');
    for (const [path, when, skip] of [['check', 'response', 0], ['keys', 'request', 0], ['keys', 'response', 0], ['snapshot', 'response', 0], ['snapshot', 'request', 1]] as const) {
      net.fail(`/sync/v1/${path}`, when, skip);
      await expect(client.sync(), path).rejects.toMatchObject({ code: 'offline' });
    }
    const report = await client.sync();
    expect(report).toMatchObject({ loaded: [], changedTables: ['work_orders'] });
    expect(await client.rows('work_orders')).toHaveLength(7);
    await expectInSync(w, client);
    const after = keyRequests();
    await client.sync();
    expect(keyRequests()).toBe(after);
  });

  it('keeps what the app changes while its rows are checked', async () => {
    const w = await world();
    const [goes, deleted] = ['D00D0000-0000-4000-8000-000000000001', 'D00D0000-0000-4000-8000-000000000002'].map((id) => (TEST_DB === 'mysql' || TEST_DB === 'oracle' ? id : id.toLowerCase())) as [string, string];
    for (const [id, customer] of [[goes, 1], [deleted, 2]]) await w.other.run("INSERT INTO work_orders (id, customer_id, status) VALUES (?, ?, 'open')", id, customer);
    const { client, net } = await device(w);
    await client.sync();
    const added = '11111111-2222-4333-8444-555555555555';
    await w.other.run('UPDATE customers SET region_id = 2 WHERE id = 1');
    net.before('/sync/v1/keys', async () => {
      await client.update('work_orders', { id: goes }, { status: 'done' });
      await client.delete('work_orders', { id: deleted });
      await client.insert('work_orders', { id: added, customer_id: 2, status: 'new', updated_at: '2026-12-15T08:00:00' });
    });
    await client.sync();
    expect((await client.rows('work_orders')).map((r) => [r.id, r.status]).sort()).toEqual([[added, 'new'], [goes, 'done']].sort());
    expect(await client.pendingChanges()).toBe(3);

    await client.sync();
    expect(await client.pendingChanges()).toBe(0);
    expect((await client.rows('work_orders')).map((r) => r.id)).toEqual([added]);
    expect(await w.other.get('SELECT count(*) AS n FROM work_orders WHERE id = ?', deleted)).toEqual({ n: 0 });
    await expectInSync(w, client);
  });

  // Oracle has no type for a time of day.
  it.skipIf(TEST_DB === 'oracle')('synchronizes times of day, also as keys', async () => {
    const hours = table('opening_hours', [col('opens'), col('closes'), col('note')]);
    const w = await world({
      tables: [hours],
      tracked: ['opening_hours'],
      extraSql: `CREATE TABLE opening_hours (opens TIME NOT NULL PRIMARY KEY, closes TIME, note VARCHAR(20));
        INSERT INTO opening_hours (opens, closes, note) VALUES ('08:30:00', '12:00:00', 'morning'), ('13:00:00', NULL, 'afternoon');`,
    });
    const { client } = await device(w, { pageSize: 1 });
    await client.sync();
    expect(client.schema.tables[0]!.columns.map((c) => c.type.kind).slice(0, 2)).toEqual(['time', 'time']);
    const rows = async () => (await client.rows('opening_hours')).map((r) => [r.opens, r.closes, r.note]);
    expect(await rows()).toEqual([['08:30:00', '12:00:00', 'morning'], ['13:00:00', null, 'afternoon']]);

    await w.other.run("UPDATE opening_hours SET closes = '12:30:00' WHERE note = 'morning'");
    await expect(client.update('opening_hours', { opens: '13:00:00' }, { closes: '25:00' })).rejects.toMatchObject({ code: 'invalid_value' });
    await client.update('opening_hours', { opens: '13:00:00' }, { closes: '17:45:00' });
    await client.insert('opening_hours', { opens: '19:00:00', closes: '22:00:00', note: 'evening' });
    expect((await client.sync()).outcomes).toEqual([]);
    const expected = [['08:30:00', '12:30:00', 'morning'], ['13:00:00', '17:45:00', 'afternoon'], ['19:00:00', '22:00:00', 'evening']];
    expect(await rows()).toEqual(expected);

    // As another device gets them from the database.
    const second = await device(w);
    await second.client.sync();
    expect((await second.client.rows('opening_hours')).map((r) => [r.opens, r.closes, r.note])).toEqual(expected);
    await client.delete('opening_hours', { opens: '08:30:00' });
    await client.sync();
    expect(await w.other.get('SELECT count(*) AS n FROM opening_hours')).toEqual({ n: 2 });
  });

  it('settles conflicts by policy and holds the server row; refused changes come back', async () => {
    const w = await world();
    const { client } = await device(w);
    await client.sync();
    await w.other.exec("UPDATE customers SET email = 'server@example.com' WHERE id = 1");
    await client.update('customers', { id: 1 }, { email: 'device@example.com', name: 'Bakery Device' });
    // Leaves the device's rows (region 1).
    await client.update('customers', { id: 2 }, { region_id: 2 });
    const report = await client.sync();
    expect(report.outcomes).toEqual([{ table: 'customers', op: 'update', key: { id: 1 }, status: 'conflict', conflicts: [{ column: 'email', winner: 'server' }] }]);
    expect(await client.get('customers', { id: 1 })).toMatchObject({ email: 'server@example.com', name: 'Bakery Device' });
    expect(await client.get('customers', { id: 2 })).toBeNull();
    await expectInSync(w, client);
  });

  it('refuses local changes the device may not make, before anything is stored', async () => {
    const w = await world();
    const { client } = await device(w);
    await client.sync();
    await expect(client.insert('regions', { id: 9, name: 'X' })).rejects.toMatchObject({ code: 'not_writable' });
    await expect(client.update('customers', { id: 1 }, { id: 7 })).rejects.toMatchObject({ code: 'key_change' });
    await expect(client.update('customers', { id: 1 }, { nope: 1 })).rejects.toMatchObject({ code: 'unknown_column' });
    await expect(client.update('customers', { id: 1 }, { region_id: 'north' })).rejects.toMatchObject({ code: 'invalid_value' });
    await expect(client.update('customers', { id: 99 }, { name: 'x' })).rejects.toMatchObject({ code: 'row_missing' });
    await expect(client.insert('customers', { email: 'no name' })).rejects.toMatchObject({ code: 'required' });
    await expect(client.insert('nope', {})).rejects.toMatchObject({ code: 'unknown_table' });
    expect(await client.pendingChanges()).toBe(0);
  });

  it('moves to a new profile version with renames, sending changes made on the old one', async () => {
    const w = await world();
    const { client, store } = await device(w);
    await client.sync();
    await client.update('work_orders', { id: OVEN }, { note: 'Check the fan' });
    const renamed = { ...WORK_ORDERS, clientName: 'orders', columns: WORK_ORDERS.columns.map((c) => (c.name === 'notes' ? { ...c, clientName: 'remarks' } : c)) };
    await w.publish([REGIONS, CUSTOMERS, renamed, PRODUCTS, LINES]);

    const report = await client.sync();
    expect(report.profile?.version).toBe(2);
    expect(await w.other.get('SELECT notes FROM work_orders WHERE id = ?', OVEN)).toEqual({ notes: 'Check the fan' });
    expect(await client.get('orders', { id: OVEN })).toMatchObject({ remarks: 'Check the fan' });
    expect(client.schema.tables.find((t) => t.name === 'work_order_lines')).toBeDefined();
    if (store instanceof SqliteStore) {
      expect(store.db.prepare("SELECT name FROM pragma_table_info('orders')").pluck().all()).toContain('remarks');
    }
    await expectInSync(w, client);
  });

  it('keeps unsent changes when its token is revoked, and sends them after signing in again', async () => {
    const w = await world();
    const { client } = await device(w);
    await client.sync();
    await client.update('customers', { id: 1 }, { name: 'Later' });
    const account = await client.account();
    const devices = (await w.browser.get('/api/devices')).json() as DeviceDto[];
    expect((await w.browser.delete(`/api/devices/${devices.find((d) => d.id === account!.device.id)!.id}`)).statusCode).toBe(204);

    const err = (await client.sync().catch((e: unknown) => e)) as SyncError;
    expect(err).toMatchObject({ code: 'invalid_token', signedOut: true });
    expect(await client.account()).toBeNull();
    expect(await client.pendingChanges()).toBe(1);

    await client.login('anna', 'password123');
    await client.sync();
    expect(await w.other.get('SELECT name FROM customers WHERE id = 1')).toEqual({ name: 'Later' });
  });

  it('stays signed in when a sync that started before signing in again fails with the old token', async () => {
    const w = await world();
    const { client, net } = await device(w);
    await client.sync();
    const old = (await client.account())!.device.id;
    // While a sync runs: the admin revokes the device, and the user signs in again.
    net.before('/sync/v1/pull', async () => {
      expect((await w.browser.delete(`/api/devices/${old}`)).statusCode).toBe(204);
      await client.login('anna', 'password123');
    });
    const err = (await client.sync().catch((e: unknown) => e)) as SyncError;
    expect(err).toMatchObject({ code: 'invalid_token', signedOut: true });
    expect(await client.account()).not.toBeNull();
    await client.sync();
    await expectInSync(w, client);
  });

  it('runs one sync at a time; asking meanwhile runs one more after it', async () => {
    const w = await world();
    const { client, net } = await device(w);
    const [a, b, c] = await Promise.all([client.sync(), client.sync(), client.sync()]);
    expect(a.loaded.length).toBe(4);
    expect(b).toBe(c);
    expect(net.calls.filter((p) => p === '/sync/v1/handshake')).toHaveLength(2);
  });
});

describe('client: another user on the device', () => {
  it('refuses while changes are unsent, then starts empty for the new user', async () => {
    const w = await world();
    expect((await w.browser.post('/api/users', { username: 'ben', password: 'password123', variables: { region_id: 2 }, profileId: w.profile.id })).statusCode).toBe(201);
    const net = new FlakyNet(w.sync);
    const client = await SyncClient.open({ store: new SqliteStore(':memory:'), transport: net, deviceName: 'Shared tablet' });
    await client.login('anna', 'password123');
    await client.sync();
    await client.update('customers', { id: 1 }, { name: 'Anna was here' });
    await expect(client.login('ben', 'password123')).rejects.toMatchObject({ code: 'pending_changes' });
    await client.sync();
    await client.login('ben', 'password123');
    expect(client.schema.tables).toEqual([]);
    await client.sync();
    expect((await client.rows('customers')).map((r) => r.region_id)).toEqual([2]);
  });
});


describe('client: live notifications', () => {
  async function waitFor(check: () => boolean | Promise<boolean>, ms = 5000) {
    const until = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > until) throw new Error('timed out waiting');
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  /** The sync port listening for real: HTTP and WebSocket as a device uses them. */
  async function liveWorld() {
    const w = await world({ live: { pollMs: 50 } });
    await w.sync.listen({ port: 0, host: '127.0.0.1' });
    const url = `http://127.0.0.1:${(w.sync.server.address() as AddressInfo).port}`;
    const client = await SyncClient.open({ store: new SqliteStore(':memory:'), transport: httpTransport(url), deviceName: 'Live tablet' });
    await client.login('anna', 'password123');
    const events: ClientEvent[] = [];
    client.subscribe((e) => events.push(e));
    const states = () => events.flatMap((e) => (e.type === 'live' ? [e.state] : []));
    const errors = () => events.flatMap((e) => (e.type === 'error' ? [e.error.code] : []));
    const deviceId = (await client.account())!.device.id;
    return { w, url, client, events, states, errors, deviceId };
  }

  it('syncs after connecting and when the server announces changes; reconnects; stops when blocked', async () => {
    const { w, url, client, events, states, errors, deviceId } = await liveWorld();
    try {
      let attempts = 0;
      const open = liveSocket(url);
      client.startLive(async () => {
        if (++attempts === 1) throw new Error('connection refused');
        return open();
      }, { minDelayMs: 20, pingMs: 1000 });
      await waitFor(() => events.some((e) => e.type === 'synced'));
      expect(states().slice(0, 4)).toEqual(['connecting', 'offline', 'connecting', 'online']);
      expect(client.schema.tables.length).toBe(5);

      // Another application writes: the server's poller tells the device, which syncs.
      await w.other.exec("UPDATE customers SET email = 'live@example.com' WHERE id = 1");
      await waitFor(async () => (await client.get('customers', { id: 1 }))?.email === 'live@example.com');

      expect((await w.browser.patch(`/api/devices/${deviceId}`, { blocked: true })).statusCode).toBe(200);
      await waitFor(() => errors().includes('device_blocked'));
      expect(states().at(-1)).toBe('stopped');
    } finally {
      await client.close();
    }
  });

  it('stops when the token is revoked and starts again after signing in', async () => {
    const { w, url, client, events, states, errors, deviceId } = await liveWorld();
    try {
      client.startLive(liveSocket(url), { minDelayMs: 20 });
      await waitFor(() => states().includes('online'));
      expect((await w.browser.delete(`/api/devices/${deviceId}`)).statusCode).toBe(204);
      await waitFor(() => errors().includes('invalid_token'));
      await waitFor(async () => (await client.account()) === null);
      expect(states().at(-1)).toBe('stopped');

      events.length = 0;
      await client.login('anna', 'password123');
      await waitFor(() => states().includes('online') && events.some((e) => e.type === 'synced'));
    } finally {
      await client.close();
    }
  });
});

describe('demo CLI', () => {
  it('signs in, syncs, shows rows and sends a change', async () => {
    const w = await world();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-link-demo-'));
    const db = path.join(dir, 'demo.db');
    let output: string[] = [];
    const io = { out: (line: string) => output.push(...line.split('\n')), password: async () => 'password123', untilInterrupted: async () => undefined };
    const cli = async (...argv: string[]) => {
      output = [];
      const code = await runCli(['--db', db, ...argv], io, new FlakyNet(w.sync));
      return { code, output };
    };
    try {
      expect(await cli('login', 'http://sync.example', 'anna')).toMatchObject({ code: 0, output: [expect.stringContaining('Signed in as anna')] });
      expect((await cli('sync')).output[0]).toBe('Synced: Field service v1 · sent 0 · loaded regions, customers, work_orders, products · pulled 0');
      expect((await cli('tables')).output[1]).toMatch(/^customers\s+2 rows {2}two-way {2}key: id$/);
      expect((await cli('insert', 'customers', 'name=Corner Shop', 'region_id=1')).output[0]).toContain('"id":-1');
      expect((await cli('update', 'customers', 'id=1', 'email=007')).code).toBe(0);
      expect((await cli('update', 'regions', 'id=1', 'name=X')).output[0]).toBe('Error (not_writable): regions only comes from the server');
      expect((await cli('status')).output).toContain('Unsent changes: 2');
      expect((await cli('sync')).output[0]).toContain('sent 2');
      expect(await w.other.get('SELECT email FROM customers WHERE id = 1')).toEqual({ email: '007' });
      const rows = (await cli('rows', 'customers')).output;
      expect(rows[0]).toMatch(/^id\s+name\s+region_id/);
      expect(rows.some((l) => /^4\s+Corner Shop/.test(l))).toBe(true);
      expect((await cli('sql', 'SELECT count(*) AS n FROM customers')).output[2]).toBe('3');
      expect((await cli('sql', 'DELETE FROM customers')).code).toBe(1);
      expect((await cli('nope')).code).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
