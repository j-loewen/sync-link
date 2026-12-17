import { describe, expect, it } from 'vitest';
import type { DeviceDto, HandshakeResult, ProfileDto } from '@sync-link/protocol';
import { HandshakeRequired } from './fake-device';
import { col, CUSTOMERS, day, LINES, PRODUCTS, REGIONS, SCHEMA, table, TEST_DB, TRACKED, WORK_ORDERS, world } from './sync-world';

const names = (h: HandshakeResult) => [...h.resnapshot].sort();
/** Decimals are sent as the database writes them: PostgreSQL keeps the column's scale. */
/** SQLite keeps decimals as numbers (24.9); the other databases with their scale (24.90). */
const decimal = (sqlite: string, scaled: string) => (TEST_DB === 'sqlite' ? sqlite : scaled);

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
    await w.expectInSync(d);

    const rows = d.rows();
    // Only region 1; phone is the device's own column and never sent.
    expect(rows.customers?.map((c) => c.id)).toEqual([1, 2]);
    expect(rows.customers?.[0]).not.toHaveProperty('phone');
    expect(rows.products?.find((p) => p.sku === 'FLT-100')).toEqual({ sku: 'FLT-100', name: 'Air filter', price: decimal('24.9', '24.90'), stock: 40, picture: null });
    expect(rows.work_orders).toEqual([
      {
        id: '6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11',
        customer_id: 1,
        technician_id: 1,
        // Oracle's DATE has a time of day: a datetime.
        scheduled_on: day('2026-12-16'),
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

    await w.other.exec(`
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
    await w.expectInSync(d);
    const rows = d.rows();
    expect(rows.customers?.map((c) => [c.id, c.name]).sort((x, y) => Number(x[0]) - Number(y[0]))).toEqual([
      [1, 'Bakery Miller & Sons'],
      [10, 'New North'],
      [12, 'Moves north'],
    ]);
    // A guid column sends guids in lower case; MySQL and Oracle have no guid type (the samples' CHAR(36) and VARCHAR2(36) are text, sent as stored).
    expect(rows.work_orders?.map((o) => o.id)).toEqual([TEST_DB === 'mysql' || TEST_DB === 'oracle' ? 'B3D9A4C2-0000-4000-8000-00000000000A' : 'b3d9a4c2-0000-4000-8000-00000000000a']);
    expect(rows.products?.find((p) => p.sku === 'FLT-100')).toMatchObject({ price: decimal('26.5', '26.50'), stock: 38 });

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
    await w.expectInSync(d);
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
    await w.expectInSync(d);
    expect(d.rows().customers?.[0]).toMatchObject({ id: 3, mail: 'desk@sonnenhof.example' });

    // Tracking repaired: changes recorded before are gone, so the table is loaded again.
    await w.browser.post('/api/tracking/install', { tables: [{ name: 'customers' }] });
    h = await d.sync();
    expect(names(h)).toEqual(['customers']);
    await w.expectInSync(d);

    // Tracking removed and installed again: another installation, everything again from its start.
    await w.other.exec(`UPDATE regions SET name = 'Far North' WHERE id = 1`);
    await w.browser.post('/api/tracking/remove-all', { force: true });
    await w.browser.post('/api/tracking/install', { tables: TRACKED.concat('technicians').map((name) => ({ schema: SCHEMA, name })) });
    h = await d.sync();
    expect(h.reset).toBe(false);
    expect(names(h)).toEqual(['customers', 'products', 'regions', 'technicians', 'work_orders']);
    expect(h.cursor).toBe(await w.version());
    await w.expectInSync(d);
  });

  it('pages snapshots and pulls, also with keys the wire changes (upper-case guids)', async () => {
    const w = await world();
    for (let i = 0; i < 9; i++) {
      await w.other.run(`INSERT INTO work_orders (id, customer_id, status, notes) VALUES (?, ?, 'open', ?)`, `C0FFEE00-0000-4000-8000-${String(i).padStart(12, '0')}`, 1 + (i % 2), `order ${i}`);
    }
    const d = await w.device('tablet-1', 2);
    await d.sync();
    await w.expectInSync(d);
    expect(d.rows().work_orders).toHaveLength(10);

    for (let i = 0; i < 9; i++) await w.other.run(`UPDATE work_orders SET status = ? WHERE id = ?`, `step ${i}`, `C0FFEE00-0000-4000-8000-${String(i).padStart(12, '0')}`);
    await d.handshake();
    let pages = 0;
    while ((await d.pullPage()).more) pages++;
    expect(pages).toBeGreaterThanOrEqual(4);
    await w.expectInSync(d);
  });

  it('resumes after an interrupted snapshot or pull', async () => {
    const w = await world();
    await w.other.exec(`INSERT INTO customers (id, name, region_id) VALUES (20, 'a', 1), (21, 'b', 1), (22, 'c', 1), (23, 'd', 1)`);
    const d = await w.device('tablet-1', 2);
    const h = await d.handshake();
    // The connection breaks after the first page of customers.
    expect(await d.snapshot('customers', { pages: 1 })).toBe(false);
    expect(d.hashes).not.toHaveProperty('customers');

    // The next sync loads it (and the tables never started) again.
    const again = await d.sync();
    expect(names(again)).toEqual(names(h));
    await w.expectInSync(d);

    // Ten changes; the device stores one page of them, then stops.
    for (let i = 0; i < 10; i++) await w.other.run('UPDATE customers SET email = ? WHERE id = ?', `v${i}@example.com`, 20 + (i % 4));
    await d.handshake();
    const first = await d.pullPage();
    expect(first.more).toBe(true);
    const stored = d.cursor;
    const resumed = await d.sync();
    expect(resumed).toMatchObject({ resnapshot: [], cursor: stored });
    await w.expectInSync(d);
  });

  it('asks for a new handshake when something changed since the last one', async () => {
    const w = await world();
    const d = await w.device();
    await d.sync();

    await w.browser.patch(`/api/users/${w.anna.id}`, { variables: { region_id: 2 } });
    await expect(d.snapshot('customers')).rejects.toThrow(HandshakeRequired);
    await expect(d.pullPage()).rejects.toThrow(HandshakeRequired);
    await d.sync();
    await w.expectInSync(d);

    await w.publish([REGIONS, CUSTOMERS]);
    await expect(d.pullPage()).rejects.toThrow(HandshakeRequired);
    const h = await d.sync();
    expect(h.ops).toEqual([
      { op: 'dropTable', table: 'work_orders' },
      { op: 'dropTable', table: 'products' },
      { op: 'dropTable', table: 'work_order_lines' },
    ]);
    expect([...d.data.keys()].sort()).toEqual(['customers', 'regions']);
    await w.expectInSync(d);

    // A cursor the database never reached (it was restored from a backup): pull refuses, the handshake reloads.
    d.cursor = 1000;
    await expect(d.pullPage()).rejects.toThrow(HandshakeRequired);
    const reload = await d.sync();
    expect(names(reload)).toEqual(['customers', 'regions']);
    expect(reload.cursor).toBe(await w.version());
    await w.expectInSync(d);
  });

  it('does not send a device its own changes', async () => {
    const w = await world();
    const mine = await w.device('tablet-1');
    const other = await w.device('tablet-2');
    await mine.sync();
    await other.sync();
    const { device } = (await mine.http.get('/sync/v1/me')).json() as { device: { id: string } };

    // A write through sync-link for tablet-1 (what a push will do).
    await w.other.withOrigin(device.id, async () => void (await w.other.run(`UPDATE customers SET name = 'Pushed' WHERE id = 1`)));
    mine.data.get('customers')!.get('[1]')!.name = 'Pushed';
    const cursor = mine.cursor;
    const page = await mine.pullPage();
    expect(page.changes).toEqual([]);
    expect(page.cursor).toBeGreaterThan(cursor!);
    await w.expectInSync(mine);
    // Every other device gets it.
    expect((await other.pullPage()).changes).toEqual([{ table: 'customers', op: 'upsert', row: expect.objectContaining({ id: 1, name: 'Pushed' }) }]);

    // Changed by someone else afterwards: tablet-1 gets the row again.
    await w.other.exec(`UPDATE customers SET email = 'later@example.com' WHERE id = 1`);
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
    await w.expectInSync(d);

    // Another profile: the device drops everything and starts from that one.
    const other = (await w.browser.post('/api/profiles', { name: 'Other' })).json() as ProfileDto;
    await w.publish([PRODUCTS], other.id);
    await w.browser.patch(`/api/users/${w.anna.id}`, { profileId: other.id });
    h = await d.sync();
    expect(h).toMatchObject({ reset: true, profile: { id: other.id, version: 1 }, resnapshot: ['products'] });
    expect(h.ops).toEqual([expect.objectContaining({ op: 'createTable' })]);
    expect([...d.data.keys()]).toEqual(['products']);
    await w.expectInSync(d);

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
    await w.other.exec(TEST_DB === 'sqlite' ? 'PRAGMA foreign_keys = OFF; DROP TABLE work_order_lines; DROP TABLE work_orders;' : 'DROP TABLE work_order_lines; DROP TABLE work_orders;');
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
    await w.expectInSync(d);

    await w.browser.post('/api/tracking/install', { tables: TRACKED.map((name) => ({ schema: SCHEMA, name })) });
    await w.other.exec(`UPDATE customers SET name = 'After install' WHERE id = 1`);
    h = await d.sync();
    expect(h.installationId).not.toBeNull();
    expect(names(h)).toEqual(['customers', 'products', 'regions', 'work_orders']);
    await w.expectInSync(d);
  });
});

/** Reads a table that is neither in the profile nor tracked. */
const MY_REGION = { ...REGIONS, filter: 'id IN (SELECT region_id FROM technicians WHERE login = {{user.username}})' };

describe('getting data: filters that depend on more than the row', () => {
  it('corrects the rows when only another table changed', async () => {
    const w = await world({ tables: [MY_REGION, CUSTOMERS, WORK_ORDERS, PRODUCTS, LINES] });
    const d = await w.device('tablet-1', 2);
    const h = await d.sync();
    expect(h.verify).toEqual(['regions', 'work_orders']);
    await w.expectInSync(d);
    expect(d.rows().regions?.map((r) => r.id)).toEqual([1]);
    // Nothing changed: the device's rows are confirmed without reading their keys.
    await d.sync();
    expect(d.corrected).toEqual([]);

    // A table the server does not track.
    await w.other.run('UPDATE technicians SET region_id = 2 WHERE id = 1');
    await d.sync();
    expect(d.corrected).toEqual(['regions']);
    expect(d.rows().regions?.map((r) => r.id)).toEqual([2]);

    // A customer comes with its orders (more than a page), another one leaves with its.
    for (let i = 0; i < 5; i++) {
      await w.other.run("INSERT INTO work_orders (id, customer_id, status) VALUES (?, 3, 'open')", `D00D0000-0000-4000-8000-00000000000${i}`);
    }
    await d.sync();
    expect(d.rows().work_orders).toHaveLength(1);
    await w.other.run('UPDATE customers SET region_id = 1 WHERE id = 3');
    await w.other.run('UPDATE customers SET region_id = 2 WHERE id = 1');
    const again = await d.sync();
    expect(again.resnapshot).toEqual([]);
    expect(d.corrected).toEqual(['work_orders']);
    expect(d.rows().work_orders).toHaveLength(6);
    await w.expectInSync(d);

    // An order of its own rows changes: no reason to look at the keys. A new one is.
    await w.other.run("UPDATE work_orders SET status = 'done' WHERE customer_id = 3");
    await d.sync();
    expect(d.corrected).toEqual([]);
    await w.other.run("INSERT INTO work_orders (id, customer_id, status) VALUES ('D00D0000-0000-4000-8000-0000000000FF', 3, 'open')");
    await d.sync();
    expect(d.corrected).toEqual(['work_orders']);
    await w.expectInSync(d);
  });

  it('notices a pushed row that leaves again because of another table', async () => {
    const w = await world();
    const d = await w.device();
    await d.sync();
    const states = { ...d.rowStates };
    const id = '11111111-2222-4333-8444-555555555555';
    d.insert('work_orders', { id, customer_id: 2, technician_id: null, scheduled_on: null, status: 'open', note: null, updated_at: '2026-12-15T08:00:00' });
    await d.pushAll();
    // The server's rows are those of the last check again; the device holds one more.
    await w.other.run('UPDATE customers SET region_id = 2 WHERE id = 2');
    await d.sync();
    expect(d.row('work_orders', { id })).toBeUndefined();
    expect(d.rowStates).toEqual(states);
    await w.expectInSync(d);
  });

  it('leaves clients alone that do not know of it', async () => {
    const w = await world();
    const d = await w.device();
    d.oldClient = true;
    await d.sync();
    await w.other.run('UPDATE customers SET region_id = 2 WHERE id = 1');
    await d.sync();
    expect(d.rows().customers?.map((c) => c.id)).toEqual([2]);
    expect(d.rows().work_orders).toHaveLength(1);
    d.oldClient = false;
    await d.sync();
    await w.expectInSync(d);
  });

  it('checks requests, and logs only failures', async () => {
    const w = await world();
    const d = await w.device();
    await d.sync();
    const post = async (url: string, body: object) => {
      const res = await d.http.post(url, { token: d.token, ...body });
      return [res.statusCode, (res.json() as { error?: string }).error];
    };
    const state = d.rowStates.work_orders!;
    expect(state).toMatch(/^1\.[0-9a-f]{32}$/);
    expect(await post('/sync/v1/check', { tables: { work_orders: state } })).toEqual([200, undefined]);
    expect(await post('/sync/v1/check', { tables: { work_orders: 'x' } })).toEqual([400, 'bad_request']);
    expect(await post('/sync/v1/check', { tables: { work_order_lines: null } })).toEqual([400, 'unknown_table']);
    expect(await post('/sync/v1/keys', { table: 'nope' })).toEqual([400, 'unknown_table']);
    expect(await post('/sync/v1/keys', { table: 'work_orders', state: '1.zz' })).toEqual([400, 'bad_request']);
    expect(await post('/sync/v1/check', { token: 'old', tables: {} })).toEqual([409, 'handshake_required']);
    expect(await post('/sync/v1/keys', { token: 'old', table: 'work_orders' })).toEqual([409, 'handshake_required']);
    for (const url of ['/sync/v1/check', '/sync/v1/keys']) {
      expect((await w.sync.inject({ method: 'POST', url, payload: {} })).statusCode).toBe(401);
      expect((await w.browser.post(url, {})).statusCode).toBe(404);
    }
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
    const customers = async () => (await w.other.column<number>('SELECT id FROM customers')).filter((id) => id >= 100);
    const orders = () => w.other.column<string>('SELECT id FROM work_orders ORDER BY id');

    for (let step = 0; step < 250; step++) {
      const r = random();
      if (r < 0.55) {
        // Another application writes. Customers take their work orders to another region with them.
        const own = await customers();
        const write = pick([
          async () => await w.other.run('INSERT INTO customers (id, name, region_id) VALUES (?, ?, ?)', nextCustomer++, `c${step}`, pick([1, 2])),
          async () => await w.other.run('UPDATE customers SET name = ?, region_id = ? WHERE id = ?', `n${step}`, pick([1, 2]), pick([1, 2, 3, ...own])),
          async () => own.length && (await w.other.run('DELETE FROM customers WHERE id = ?', pick(own))),
          async () => await w.other.run('UPDATE customers SET email = ? WHERE id = ?', `e${step}@example.com`, pick([1, 2, 3])),
          async () => await w.other.run('UPDATE products SET stock = stock + 1, price = ? WHERE sku = ?', Math.round(random() * 10000) / 100, pick(['FLT-100', 'VLV-220', 'SRV-HR'])),
          async () =>
            await w.other.run(`INSERT INTO work_orders (id, customer_id, status) VALUES (?, ?, 'open')`, `D00D0000-0000-4000-8000-${String(nextOrder++).padStart(12, '0')}`, pick([1, 2, 3])),
          async () => {
            const ids = await orders();
            if (ids.length) await w.other.run('UPDATE work_orders SET status = ?, notes = ? WHERE id = ?', `s${step}`, `n${step}`, pick(ids));
          },
          async () => {
            const ids = (await orders()).filter((id) => id.toLowerCase().startsWith('d00d'));
            if (ids.length) await w.other.run('DELETE FROM work_orders WHERE id = ?', pick(ids));
          },
        ]);
        await write();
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
        await w.expectInSync(d);
      }
    }
    for (const d of devices) {
      await d.sync();
      await w.expectInSync(d);
    }
  }, 120_000); // thousands of round trips: about a minute against a database server over a slow link
});
