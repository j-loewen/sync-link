/**
 * The TypeScript client (clients/core) against the real server, over a network that can fail:
 * offline edits, lost requests and responses, conflicts, schema versions, signing out. Runs with
 * the SQLite store and with the memory store.
 */
import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { MemoryStore, SyncClient, SyncError, type ClientStore, type Transport } from '@sync-link/client-core';
import { SqliteStore } from '@sync-link/client-node-sqlite';
import type { DeviceDto, WireRow } from '@sync-link/protocol';
import { CUSTOMERS, LINES, PRODUCTS, REGIONS, world, WORK_ORDERS, type World } from './sync-world';

const OVEN = '6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11';

/** The sync port in memory; `fail` loses the next request to a path before or after the server handled it. */
class FlakyNet implements Transport {
  private failures: { path: string; when: 'request' | 'response'; skip: number }[] = [];
  readonly calls: string[] = [];

  constructor(private readonly app: FastifyInstance) {}

  /** The `skip + 1`th request to `path` from now is lost. */
  fail(path: string, when: 'request' | 'response', skip = 0) {
    this.failures.push({ path, when, skip });
  }

  async request(method: 'GET' | 'POST', path: string, body: unknown, token: string | null) {
    this.calls.push(path);
    const i = this.failures.findIndex((f) => f.path === path);
    const failure = i >= 0 && this.failures[i]!.skip-- === 0 ? this.failures.splice(i, 1)[0] : undefined;
    if (failure?.when === 'request') throw new Error('connection reset');
    const res = await this.app.inject({ method, url: path, payload: body as object, headers: token ? { authorization: `Bearer ${token}` } : {} });
    if (failure?.when === 'response') throw new Error('connection reset');
    return { status: res.statusCode, body: res.body ? (JSON.parse(res.body) as unknown) : null };
  }
}

const STORES: [string, () => ClientStore][] = [
  ['sqlite', () => new SqliteStore(':memory:')],
  ['memory', () => new MemoryStore()],
];

const order = (rows: WireRow[], key: string[]) => {
  const k = (r: WireRow) => JSON.stringify(key.map((n) => r[n]));
  return [...rows].sort((a, b) => (k(a) < k(b) ? -1 : k(a) > k(b) ? 1 : 0));
};

describe.each(STORES)('client with the %s store', (_name, makeStore) => {
  async function device(w: World, { pageSize = 500, batchSize = 100, username = 'anna' } = {}) {
    const net = new FlakyNet(w.sync);
    const store = makeStore();
    const client = await SyncClient.open({ store, transport: net, deviceName: 'Test tablet', platform: 'test', pageSize, batchSize });
    await client.login(username, 'password123');
    return { client, net, store };
  }

  /** The client holds exactly the rows (and values) the database has for it. */
  async function expectInSync(w: World, client: SyncClient) {
    const { rows, columns } = w.expected();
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

    // Another application writes; a customer moves to another region (leaves the device's rows).
    w.other.exec(`UPDATE customers SET email = 'new@bakery.example' WHERE id = 1;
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
    await client.insert('work_orders', { id, customer_id: -1, technician_id: null, scheduled_on: '2026-12-20', status: 'open', note: 'New', updated_at: '2026-12-15T08:00:00' });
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
    expect(w.other.prepare('SELECT id, name, phone FROM customers WHERE id = 4').get()).toEqual({ id: 4, name: 'Fresh', phone: '555' });
    expect(w.other.prepare('SELECT customer_id FROM work_orders WHERE id = ?').get(id)).toEqual({ customer_id: 4 });
    expect(w.other.prepare('SELECT quantity FROM work_order_lines WHERE work_order_id = ?').get(id)).toEqual({ quantity: 2 });
    expect(w.other.prepare('SELECT count(*) AS n FROM work_orders WHERE id = ?').get(OVEN)).toEqual({ n: 0 });
    await expectInSync(w, client);

    // The next temporary key is new: the server remembers -1.
    expect((await client.insert('customers', { name: 'Second', region_id: 1 })).id).toBe(-2);
    await client.sync();
    expect(w.other.prepare("SELECT id FROM customers WHERE name = 'Second'").get()).toEqual({ id: 5 });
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
    expect(w.other.prepare("SELECT count(*) AS n FROM customers WHERE name = 'Once'").get()).toEqual({ n: 1 });
    expect(await client.pendingChanges()).toBe(2);

    w.other.exec("UPDATE regions SET name = 'North' WHERE id = 1; UPDATE customers SET phone = '1' WHERE id = 1;");
    net.fail('/sync/v1/pull', 'response');
    await expect(client.sync()).rejects.toMatchObject({ code: 'offline' });
    expect(await client.pendingChanges()).toBe(0);
    await client.sync();
    expect(w.other.prepare("SELECT count(*) AS n FROM customers WHERE name = 'Once'").get()).toEqual({ n: 1 });
    await expectInSync(w, client);
  });

  it('settles conflicts by policy and holds the server row; refused changes come back', async () => {
    const w = await world();
    const { client } = await device(w);
    await client.sync();
    w.other.exec("UPDATE customers SET email = 'server@example.com' WHERE id = 1");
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
    expect(w.other.prepare('SELECT notes FROM work_orders WHERE id = ?').get(OVEN)).toEqual({ notes: 'Check the fan' });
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
    expect(w.other.prepare('SELECT name FROM customers WHERE id = 1').get()).toEqual({ name: 'Later' });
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

