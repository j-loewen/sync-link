import { describe, expect, it } from 'vitest';
import type { ConflictDto, PushResult, WireRow } from '@sync-link/protocol';
import { HandshakeRequired } from './fake-device';
import { col, day, LINES, PRODUCTS, REGIONS, SCHEMA, table, TRACKED, world } from './sync-world';

/** Tables with a policy for every case. */
const CUSTOMERS = table(
  'customers',
  [
    col('id'),
    col('name', { conflictPolicy: 'clientWins' }),
    col('region_id'),
    col('email'),
    col('phone', { mode: 'clientOwned' }),
    col('created_at', { mode: 'readOnly' }),
  ],
  { filter: 'region_id = {{user.region_id}}', conflictPolicy: 'serverWins' },
);
const WORK_ORDERS = table(
  'work_orders',
  [
    col('id'),
    col('customer_id'),
    col('technician_id'),
    col('scheduled_on'),
    col('status', { conflictPolicy: 'lastWriteWins' }),
    col('notes', { clientName: 'note', conflictPolicy: 'manual' }),
    col('updated_at'),
  ],
  { filter: 'customer_id IN (SELECT id FROM customers WHERE region_id = {{user.region_id}})', conflictPolicy: 'manual' },
);
/** Devices add lines; the price comes from the insert default. */
const ORDER_LINES = { ...LINES, columns: LINES.columns.filter((c) => c.name !== 'unit_price'), insertDefaults: { unit_price: '12.5' } };
const TABLES = [REGIONS, CUSTOMERS, WORK_ORDERS, PRODUCTS, ORDER_LINES];
const OVEN = '6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11';

async function pushWorld() {
  const w = await world({ tables: TABLES, tracked: [...TRACKED, 'work_order_lines'] });
  const get = <T = Record<string, unknown>>(sql: string, ...params: unknown[]) => w.other.get<T>(sql, ...params);
  const all = <T = Record<string, unknown>>(sql: string, ...params: unknown[]) => w.other.all<T>(sql, ...params);
  const conflicts = async (state = 'open') => (await w.browser.get(`/api/conflicts?state=${state}`)).json() as ConflictDto[];
  return { ...w, get, all, conflicts };
}

const lastPush = (d: { pushes: PushResult[] }) => d.pushes.at(-1)!;

describe('sending changes: push', () => {
  it('applies inserts, updates and deletes; other devices get them, the device not again', async () => {
    const w = await pushWorld();
    const d = await w.device('tablet-1');
    const other = await w.device('tablet-2');
    await d.sync();
    await other.sync();

    // The database assigns customer keys: the device uses a temporary one, and refers to it.
    const customer = d.insert('customers', { name: 'Fresh', region_id: 1, email: 'f@example.com', phone: '555' });
    expect(customer.id).toBe(-1);
    const order = d.insert('work_orders', {
      id: '11111111-2222-4333-8444-555555555555',
      customer_id: customer.id!,
      technician_id: null,
      scheduled_on: day('2026-12-20'),
      status: 'open',
      note: 'New order',
      updated_at: '2026-12-15T08:00:00',
    });
    d.insert('work_order_lines', { work_order_id: order.id!, line_no: 1, sku: 'FLT-100', quantity: 2 });
    d.update('customers', { id: 1 }, { name: 'Bakery M.', phone: '+1 999' });
    d.delete('work_orders', { id: OVEN });
    await d.sync();

    const { results, replayed } = lastPush(d);
    expect(replayed).toBe(false);
    expect(results.map((r) => r.status)).toEqual(['applied', 'applied', 'applied', 'applied', 'applied']);
    expect(results[0]).toMatchObject({ key: { id: 4 }, row: { id: 4, name: 'Fresh', email: 'f@example.com', created_at: expect.any(String) } });
    expect(results[0]?.row).not.toHaveProperty('phone');
    expect(results[1]?.row).toMatchObject({ customer_id: 4 });
    expect(results[2]).not.toHaveProperty('row'); // the device gets no rows of work_order_lines
    expect(results[4]).toMatchObject({ row: null });

    expect(await w.get('SELECT id, name, region_id, email, phone FROM customers WHERE id = 4')).toEqual({ id: 4, name: 'Fresh', region_id: 1, email: 'f@example.com', phone: '555' });
    expect(await w.get(`SELECT customer_id, notes, updated_at FROM work_orders WHERE id = ?`, order.id)).toEqual({ customer_id: 4, notes: 'New order', updated_at: '2026-12-15 08:00:00' });
    expect(await w.get(`SELECT quantity, unit_price FROM work_order_lines WHERE work_order_id = ?`, order.id)).toEqual({ quantity: 2, unit_price: 12.5 });
    expect(await w.get('SELECT name, phone FROM customers WHERE id = 1')).toEqual({ name: 'Bakery M.', phone: '+1 999' });
    expect(await w.get(`SELECT count(*) AS n FROM work_orders WHERE id = ?`, OVEN)).toEqual({ n: 0 });

    // The device holds its rows under their final keys; nothing comes back by pull.
    expect(d.row('customers', { id: -1 })).toBeUndefined();
    expect(d.row('customers', { id: 4 })).toMatchObject({ name: 'Fresh', phone: '555' });
    expect(d.row('work_orders', { id: order.id! })).toMatchObject({ customer_id: 4 });
    await w.expectInSync(d);
    expect((await d.pullPage()).changes).toEqual([]);

    await other.sync();
    await w.expectInSync(other);
    expect(other.row('customers', { id: 4 })).not.toHaveProperty('phone');
  });

  it('merges column by column and settles conflicts by policy', async () => {
    const w = await pushWorld();
    const d = await w.device();
    await d.sync();

    await w.other.exec(`UPDATE customers SET name = 'Server name', email = 'server@example.com' WHERE id = 1`);
    await w.other.exec(`UPDATE customers SET name = 'Garage S.' WHERE id = 2`);
    d.update('customers', { id: 1 }, { name: 'Device name', email: 'device@example.com' });
    d.update('customers', { id: 2 }, { email: 'device-only@example.com' });
    // Changed on the device like on the server: no conflict.
    await w.other.exec(`UPDATE work_orders SET scheduled_on = '2026-12-24' WHERE id = '${OVEN}'`);
    d.update('work_orders', { id: OVEN }, { scheduled_on: day('2026-12-24') });
    await d.sync();

    const { results } = lastPush(d);
    expect(results[0]).toMatchObject({
      status: 'conflict',
      conflicts: [
        { column: 'name', winner: 'device' }, // clientWins (the column's policy)
        { column: 'email', winner: 'server' }, // serverWins (the table's)
      ],
      row: { name: 'Device name', email: 'server@example.com' },
    });
    expect(results[1]).toMatchObject({ status: 'applied', row: { name: 'Garage S.', email: 'device-only@example.com' } });
    expect(results[2]).toMatchObject({ status: 'applied' });
    expect(await w.all('SELECT name, email FROM customers WHERE id IN (1, 2) ORDER BY id')).toEqual([
      { name: 'Device name', email: 'server@example.com' },
      { name: 'Garage S.', email: 'device-only@example.com' },
    ]);
    await w.expectInSync(d);
  });

  it('last change wins, on the server clock; manual conflicts wait for the admin', async () => {
    const w = await pushWorld();
    const d = await w.device();
    await d.sync();
    // The device's clock is an hour behind: its change, made after the server's, still wins.
    d.clockSkewMs = -3_600_000;
    await w.other.exec(`UPDATE work_orders SET status = 'server', notes = 'Server note' WHERE id = '${OVEN}'`);
    await new Promise((r) => setTimeout(r, 5));
    d.update('work_orders', { id: OVEN }, { status: 'device', note: 'Device note' });
    await d.sync();
    expect(lastPush(d).results[0]).toMatchObject({
      status: 'conflict',
      conflicts: [
        { column: 'status', winner: 'device' },
        { column: 'note', winner: 'manual' },
      ],
    });
    expect(await w.get(`SELECT status, notes FROM work_orders WHERE id = '${OVEN}'`)).toEqual({ status: 'device', notes: 'Server note' });
    expect(d.row('work_orders', { id: OVEN })).toMatchObject({ status: 'device', note: 'Server note' });

    // The server's change is the later one now.
    d.update('work_orders', { id: OVEN }, { status: 'early' });
    await new Promise((r) => setTimeout(r, 5));
    await w.other.exec(`UPDATE work_orders SET status = 'later' WHERE id = '${OVEN}'`);
    d.clockSkewMs = 0;
    await d.sync();
    expect(lastPush(d).results[0]).toMatchObject({ status: 'conflict', conflicts: [{ column: 'status', winner: 'server' }] });
    await w.expectInSync(d);

    // The admin's queue.
    const [open, ...more] = await w.conflicts();
    expect(more).toEqual([]);
    expect(open).toMatchObject({
      kind: 'update',
      table: { schema: SCHEMA, name: 'work_orders' },
      deviceTable: 'work_orders',
      key: { id: OVEN },
      column: 'notes',
      baseValue: 'Oven ventilation',
      serverValue: 'Server note',
      deviceValue: 'Device note',
      user: { username: 'anna' },
      device: { name: 'Test tablet' },
      resolvedAt: null,
    });
    expect((await w.browser.get('/api/conflicts/count')).json()).toEqual({ open: 1 });

    // Decided for the device: written now, and every device gets it (the one that made it too).
    const decided = await w.browser.post(`/api/conflicts/${open!.id}/resolve`, { use: 'device' });
    expect(decided.json()).toMatchObject({ resolution: 'device', resolvedAt: expect.any(String) });
    expect(await w.get(`SELECT notes FROM work_orders WHERE id = '${OVEN}'`)).toEqual({ notes: 'Device note' });
    await d.sync();
    expect(d.row('work_orders', { id: OVEN })).toMatchObject({ note: 'Device note' });
    expect((await w.browser.post(`/api/conflicts/${open!.id}/resolve`, { use: 'server' })).json()).toMatchObject({ error: 'conflict_resolved' });
    expect(await w.conflicts()).toEqual([]);
    expect(await w.conflicts('resolved')).toHaveLength(1);
  });

  it('settles deletes of rows the server changed by the table policy', async () => {
    const w = await pushWorld();
    const d = await w.device();
    await d.sync();

    await w.other.exec(`UPDATE customers SET email = 'changed@example.com' WHERE id = 2`);
    d.delete('customers', { id: 2 }); // serverWins: the row stays, the device gets it back
    await w.other.exec(`UPDATE work_orders SET status = 'started' WHERE id = '${OVEN}'`);
    d.delete('work_orders', { id: OVEN }); // manual: the row stays until the admin decides
    d.delete('customers', { id: 1 }); // unchanged, but its work orders refer to it
    await d.sync();

    const [kept, queued, refused] = lastPush(d).results;
    expect(kept).toMatchObject({ status: 'conflict', conflicts: [{ column: null, winner: 'server' }], row: { id: 2, email: 'changed@example.com' } });
    expect(queued).toMatchObject({ status: 'conflict', conflicts: [{ column: null, winner: 'manual' }], row: { id: OVEN, status: 'started' } });
    expect(refused).toMatchObject({ status: 'rejected', reason: 'db_error', message: expect.stringMatching(/FOREIGN KEY|REFERENCE constraint|child record found/i), row: { id: 1 } });
    await w.expectInSync(d);

    const [open] = await w.conflicts();
    expect(open).toMatchObject({ kind: 'delete', column: null, key: { id: OVEN } });
    await w.browser.post(`/api/conflicts/${open!.id}/resolve`, { use: 'device' });
    expect(await w.get(`SELECT count(*) AS n FROM work_orders WHERE id = '${OVEN}'`)).toEqual({ n: 0 });
    await d.sync();
    expect(d.row('work_orders', { id: OVEN })).toBeUndefined();
    await w.expectInSync(d);
  });

  it('refuses what the device may not change, and the device gets the server row back', async () => {
    const w = await pushWorld();
    const d = await w.device();
    await d.sync();
    const now = new Date().toISOString();

    d.update('customers', { id: 1 }, { created_at: '2000-01-01T00:00:00', email: 'ok@example.com' });
    d.insert('regions', { id: 9, name: 'Nowhere' });
    d.outbox.push({ op: 'update', table: 'customers', key: { id: 3 }, values: { name: 'Not mine' }, base: {}, changedAt: now });
    d.insert('customers', { name: 'Other region', region_id: 2 });
    d.outbox.push({ op: 'update', table: 'customers', key: { id: 2 }, values: { id: 5 }, base: { id: 2 }, changedAt: now });
    d.update('customers', { id: 2 }, { name: 'x'.repeat(101) });
    d.update('customers', { id: 2 }, { name: null });
    d.insert('work_orders', { id: '22222222-2222-4333-8444-555555555555', customer_id: 999, status: 'open', updated_at: '2026-12-15T08:00:00' });
    d.update('customers', { id: 2 }, { email: 'still@example.com' });
    await d.sync();

    expect(lastPush(d).results.map((r) => [r.status, r.reason ?? null, r.ignored ?? null])).toEqual([
      ['applied', null, ['created_at']],
      ['rejected', 'not_writable', null],
      ['rejected', 'outside_filter', null],
      ['rejected', 'outside_filter', null],
      ['rejected', 'key_change', null],
      ['rejected', 'invalid_value', null],
      ['rejected', 'invalid_value', null],
      ['rejected', 'db_error', null],
      ['applied', null, null],
    ]);
    expect(lastPush(d).results[5]?.message).toBe('name: longer than 100 characters');
    expect(lastPush(d).results[2]?.row).toBeNull();
    expect(await w.get('SELECT email, created_at FROM customers WHERE id = 1')).toEqual({ email: 'ok@example.com', created_at: expect.not.stringMatching(/^2000/) });
    expect(await w.get(`SELECT count(*) AS n FROM customers WHERE name IN ('Not mine', 'Other region') OR id = 5`)).toEqual({ n: 0 });
    expect(await w.get('SELECT count(*) AS n FROM regions')).toEqual({ n: 2 });
    expect(await w.get('SELECT name, email FROM customers WHERE id = 2')).toEqual({ name: 'Garage Schmidt', email: 'still@example.com' });
    // The device's rows are the server's again.
    await w.expectInSync(d);
    expect(d.row('regions', { id: 9 })).toBeUndefined();
  });

  it('applies changes of one row in order: a second change is no conflict with the first', async () => {
    const w = await pushWorld();
    const d = await w.device('tablet-1');
    await d.sync();
    // email: serverWins. Two local edits, then a delete of another row edited first.
    d.update('customers', { id: 1 }, { email: 'first@example.com' });
    d.update('customers', { id: 1 }, { email: 'second@example.com' });
    d.update('work_orders', { id: OVEN }, { status: 'scheduled' });
    d.delete('work_orders', { id: OVEN });
    await d.sync();
    expect(lastPush(d).results.map((r) => r.status)).toEqual(['applied', 'applied', 'applied', 'applied']);
    expect(await w.get('SELECT email FROM customers WHERE id = 1')).toEqual({ email: 'second@example.com' });
    expect(await w.get('SELECT count(*) AS n FROM work_orders WHERE id = ?', OVEN)).toEqual({ n: 0 });
    expect(await w.conflicts()).toEqual([]);
  });

  it('applies a batch once, also when the device sends it again', async () => {
    const w = await pushWorld();
    const d = await w.device();
    await d.sync();
    d.insert('customers', { name: 'Once', region_id: 1 });
    d.update('customers', { id: 1 }, { email: 'once@example.com' });

    // The response is lost: the device sends the same batch again.
    const lost = (await d.pushBatch({ dropResponse: true }))!;
    expect(lost.replayed).toBe(false);
    await w.other.exec(`UPDATE customers SET email = 'later@example.com' WHERE name = 'Once'`);
    await d.sync();
    const again = lastPush(d);
    expect(again.replayed).toBe(true);
    expect(again.results.map((r) => r.status)).toEqual(lost.results.map((r) => r.status));
    expect(again.results[0]).toMatchObject({ key: lost.results[0]!.key, row: { email: 'later@example.com' } });
    expect(await w.get(`SELECT count(*) AS n FROM customers WHERE name = 'Once'`)).toEqual({ n: 1 });
    await w.expectInSync(d);

    // A change that refers to a temporary key the device did not replace yet still finds the row.
    d.outbox.push({ op: 'update', table: 'customers', key: { id: -1 }, values: { email: 'by-temp-key@example.com' }, base: { email: 'later@example.com' }, changedAt: new Date().toISOString() });
    d.data.get('customers')!.set('[-1]', { id: -1 });
    await d.sync();
    expect(await w.get(`SELECT email FROM customers WHERE name = 'Once'`)).toEqual({ email: 'by-temp-key@example.com' });
  });

  it('keeps local changes when rows arrive before they are sent', async () => {
    const w = await pushWorld();
    const d = await w.device();
    await d.sync();
    d.update('customers', { id: 1 }, { email: 'local@example.com' });
    await w.other.exec(`UPDATE customers SET name = 'Server', email = 'server@example.com' WHERE id = 1`);
    // A pull before the push (another sync run's pull, or a live update): the server's name, the local email.
    await d.pullPage();
    expect(d.row('customers', { id: 1 })).toMatchObject({ name: 'Server', email: 'local@example.com' });
    // The change's base is still the value the device started from: a real conflict (serverWins).
    await d.sync();
    expect(lastPush(d).results[0]).toMatchObject({ status: 'conflict', conflicts: [{ column: 'email', winner: 'server' }] });
    await w.expectInSync(d);
  });

  it('takes changes made on an older schema version, with today\'s rules', async () => {
    const w = await pushWorld();
    const d = await w.device();
    await d.sync();
    d.update('customers', { id: 1 }, { email: 'old-names@example.com', phone: '+1 from v1' });

    // Version 2: email is called "mail" on devices; the phone is the server's now (read-only).
    await w.publish(
      TABLES.map((t) =>
        t.name !== 'customers'
          ? t
          : {
              ...t,
              columns: t.columns.map((c) => (c.name === 'email' ? { ...c, clientName: 'mail' } : c.name === 'phone' ? { ...c, mode: 'readOnly' as const } : c)),
            },
      ),
    );
    const h = await d.sync();
    expect(h.ops).toEqual([{ op: 'renameColumn', table: 'customers', column: 'email', to: 'mail' }, expect.objectContaining({ op: 'alterColumn' })]);
    expect(lastPush(d).results[0]).toMatchObject({ status: 'applied', ignored: ['phone'] });
    expect(await w.get('SELECT phone, email FROM customers WHERE id = 1')).toEqual({ phone: '+1 204 555 0101', email: 'old-names@example.com' });
    // Phone is sent to devices now: the table is loaded again, with the server's phone.
    expect(h.resnapshot).toEqual(['customers']);
    expect(d.row('customers', { id: 1 })).toMatchObject({ phone: '+1 204 555 0101', mail: 'old-names@example.com' });
    await w.expectInSync(d);
  });

  it('checks the token, the tables and the version; serves push only on the sync port', async () => {
    const w = await pushWorld();
    const d = await w.device();
    await d.sync();
    const body = (extra: object) => ({
      token: d.token,
      batchId: 'b-1',
      schema: d.ref,
      clientTime: new Date().toISOString(),
      changes: [{ op: 'update', table: 'nope', key: { id: 1 }, values: { name: 'x' }, changedAt: new Date().toISOString() }],
      ...extra,
    });
    expect((await w.admin.inject({ method: 'POST', url: '/sync/v1/push', payload: body({}) })).statusCode).toBe(404);
    expect((await w.sync.inject({ method: 'POST', url: '/sync/v1/push', payload: body({}) })).statusCode).toBe(401);
    expect((await d.http.post('/sync/v1/push', body({ changes: [] }))).statusCode).toBe(400);
    expect((await d.http.post('/sync/v1/push', body({ token: 'stale' }))).json()).toMatchObject({ error: 'handshake_required' });
    expect((await d.http.post('/sync/v1/push', body({}))).json()).toMatchObject({ results: [{ status: 'rejected', reason: 'unknown_table' }] });
    expect((await d.http.post('/sync/v1/push', body({ batchId: 'b-2', schema: { profileId: 'gone', version: 1 }, changes: [{ op: 'delete', table: 'customers', key: { id: 1 }, changedAt: new Date().toISOString() }] }))).json()).toMatchObject({
      results: [{ status: 'rejected', reason: 'unknown_table' }],
    });

    // Conflicts are the admin's.
    expect((await w.admin.inject({ method: 'GET', url: '/api/conflicts' })).statusCode).toBe(401);
    expect((await w.sync.inject({ method: 'GET', url: '/api/conflicts' })).statusCode).toBe(404);
  });
});

describe('sending changes: randomized', () => {
  it('converges devices and database through random offline edits, server writes and lost responses', async () => {
    const w = await pushWorld();
    // SEED=<n> tries another run.
    let seed = Number(process.env.SEED ?? 8);
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
    const devices = [await w.device('tablet-1', 3, 2), await w.device('tablet-2', 500, 100), await w.device('phone-1', 1, 1)];
    for (const d of devices) await d.sync();
    let n = 0;
    const rowsOf = (d: (typeof devices)[number], t: string) => [...(d.data.get(t)?.values() ?? [])];

    for (let step = 0; step < 300; step++) {
      const r = random();
      const d = pick(devices);
      if (r < 0.35) {
        // The app on a device changes something.
        const customers = rowsOf(d, 'customers');
        const orders = rowsOf(d, 'work_orders');
        const edit = pick([
          () => d.insert('customers', { name: `d${step}`, region_id: random() < 0.9 ? 1 : 2, email: null, phone: `p${step}` }),
          () => customers.length && d.update('customers', { id: pick(customers).id! }, { name: `dn${step}`, phone: `dp${step}` }),
          () => customers.length && d.update('customers', { id: pick(customers).id! }, { email: `de${step}@example.com` }),
          () => {
            const own = customers.filter((c) => typeof c.id === 'number' && (c.id < 0 || c.id > 3));
            if (own.length) d.delete('customers', { id: pick(own).id! });
          },
          () =>
            customers.length &&
            d.insert('work_orders', {
              id: `aaaaaaaa-0000-4000-8000-${String(++n).padStart(12, '0')}`,
              customer_id: pick(customers).id!,
              status: 'open',
              note: null,
              updated_at: '2026-12-15T08:00:00',
            }),
          () => orders.length && d.update('work_orders', { id: pick(orders).id! }, pick<WireRow>([{ status: `s${step}` }, { note: `n${step}` }])),
          () => orders.length && d.delete('work_orders', { id: pick(orders).id! }),
        ]);
        edit();
      } else if (r < 0.6) {
        // Another application.
        const ids = await w.other.column<number>('SELECT id FROM customers WHERE id > 3');
        const write = pick([
          () => w.other.run('UPDATE customers SET name = ?, email = ? WHERE id = ?', `s${step}`, `se${step}@example.com`, pick([1, 2, 3, ...ids])),
          async () => {
            const orderIds = await w.other.column<string>('SELECT id FROM work_orders ORDER BY id');
            if (orderIds.length) await w.other.run('UPDATE work_orders SET status = ?, notes = ? WHERE id = ?', `ss${step}`, `sn${step}`, pick(orderIds));
          },
          () => w.other.run(`INSERT INTO customers (name, region_id) VALUES (?, 1)`, `srv${step}`),
          async () => (ids.length ? w.other.run('DELETE FROM customers WHERE id = ? AND id NOT IN (SELECT customer_id FROM work_orders)', pick(ids)) : 0),
        ]);
        await write();
      } else if (r < 0.7) {
        // A push whose response is lost.
        try {
          if (d.ref) await d.pushBatch({ dropResponse: true });
        } catch (err) {
          // A stale token: the next sync handshakes first.
          if (!(err instanceof HandshakeRequired)) throw err;
        }
      } else {
        await d.sync();
        if (d.outbox.length === 0 && !d.sending) await w.expectInSync(d);
      }
    }
    for (let round = 0; round < 2; round++) for (const d of devices) await d.sync();
    for (const d of devices) {
      expect(d.outbox).toEqual([]);
      await w.expectInSync(d);
    }
    // The run went through the interesting paths.
    const pushes = devices.flatMap((d) => d.pushes);
    const results = pushes.flatMap((p) => p.results);
    const seen = {
      conflicts: results.filter((r) => r.status === 'conflict').length,
      rejected: results.filter((r) => r.status === 'rejected').length,
      serverKeys: results.filter((r) => r.key).length,
      replayed: pushes.filter((p) => p.replayed).length,
    };
    expect(seen).toEqual({ conflicts: expect.any(Number), rejected: expect.any(Number), serverKeys: expect.any(Number), replayed: expect.any(Number) });
    for (const [what, count] of Object.entries(seen)) expect(count, what).toBeGreaterThan(0);
  }, 120_000); // thousands of round trips: about a minute against a database server over a slow link
});
