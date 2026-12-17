import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { DashboardDto, DeviceDto, PruneResult, SyncLogPage, TrackingOverview } from '@sync-link/protocol';
import { devices, syncLog } from '../src/db/schema';
import { deviceClient } from './helpers';
import { TABLES, TRACKED, world, type World } from './sync-world';

const log = async (w: World, query = '') => (await w.browser.get(`/api/sync-log${query}`)).json() as SyncLogPage;
const deviceList = async (w: World) => (await w.browser.get('/api/devices')).json() as DeviceDto[];
const board = async (w: World) => (await w.browser.get('/api/dashboard')).json() as DashboardDto;

describe('the sync log', () => {
  it('keeps sign-ins, handshakes, finished snapshots, pulls with changes, pushes and failures', async () => {
    const w = await world();
    expect((await deviceClient(w.sync, 'phone-9').login('anna', 'wrong-password')).statusCode).toBe(401);
    const d = await w.device('tablet-1');
    await d.sync();
    await d.sync(); // nothing new: a handshake, no snapshot, no pull entry
    await w.other.run(`UPDATE regions SET name = 'North!' WHERE id = 1`);
    await d.sync();
    const customer = d.rows().customers![0]!;
    d.update('customers', customer, { name: 'From the tablet' });
    await d.pushAll();
    expect((await d.http.post('/sync/v1/snapshot', { token: d.token, table: 'nope', limit: 10 })).statusCode).toBe(400);
    d.http.setToken('revoked-token');
    expect((await d.http.post('/sync/v1/pull', { token: d.token, cursor: 0, limit: 10 })).statusCode).toBe(401);

    const entries = (await log(w)).entries.reverse();
    const summary = entries.map((e) => [e.kind, e.ok, e.code, e.details?.table ?? e.details?.changes ?? null]);
    expect(summary).toEqual([
      ['sign_in', false, 'wrong_login', null],
      ['sign_in', true, null, null],
      ['handshake', true, null, null],
      ['snapshot', true, null, 'regions'],
      ['snapshot', true, null, 'customers'],
      ['snapshot', true, null, 'work_orders'],
      ['snapshot', true, null, 'products'],
      ['handshake', true, null, null],
      ['handshake', true, null, null],
      ['pull', true, null, 1],
      ['push', true, null, null],
      ['snapshot', false, 'unknown_table', null],
      ['pull', false, 'invalid_token', null],
    ]);
    expect(entries[0]).toMatchObject({ username: 'anna', deviceId: null, status: 401 });
    expect(entries[1]).toMatchObject({ username: 'anna', deviceName: 'Test tablet', details: { platform: 'test' } });
    expect(entries[2]!.details).toMatchObject({ profileVersion: 1, resnapshot: ['regions', 'customers', 'work_orders', 'products'], reset: false });
    expect(entries[10]!.details).toEqual({ applied: 1, conflicts: 0, rejected: 0, replayed: false });
    expect(entries[12]).toMatchObject({ deviceId: null, username: '', status: 401 });

    // Filters and paging.
    expect((await log(w, '?errors=true')).entries.map((e) => e.code)).toEqual(['invalid_token', 'unknown_table', 'wrong_login']);
    const deviceId = entries[1]!.deviceId!;
    expect((await log(w, `?deviceId=${deviceId}&kind=push`)).entries).toHaveLength(1);
    const first = await log(w, '?limit=5');
    expect(first.entries).toHaveLength(5);
    const second = await log(w, `?limit=5&before=${first.next}`);
    expect(second.entries[0]!.id).toBeLessThan(first.entries[4]!.id);
    expect((await w.browser.get('/api/sync-log?limit=0')).statusCode).toBe(400);
  });

  it('does not count a handshake the protocol asks for as an error', async () => {
    const w = await world();
    const d = await w.device();
    await d.handshake();
    await w.publish(TABLES.slice(0, 2));
    expect((await d.http.post('/sync/v1/pull', { token: d.token, cursor: d.cursor, limit: 10 })).statusCode).toBe(409);
    const [last] = (await log(w)).entries;
    expect(last).toMatchObject({ kind: 'pull', ok: true, status: 409, code: 'handshake_required' });
    expect((await deviceList(w))[0]!.lastError).toBeNull();
  });

  it('forgets entries after SYNC_LOG_DAYS', async () => {
    const w = await world();
    await w.device();
    const old = new Date(Date.now() - 31 * 86_400_000);
    w.db.insert(syncLog).values({ at: old, kind: 'pull', ok: true, status: 200, durationMs: 1 }).run();
    expect((await log(w)).entries).toHaveLength(2);
    await w.maintenance.run();
    expect((await log(w)).entries.map((e) => e.kind)).toEqual(['sign_in']);
  });
});

describe('device status', () => {
  it('shows the latest failure until the next request works, and live connections', async () => {
    const w = await world();
    const d = await w.device();
    await d.sync();
    expect((await deviceList(w))[0]).toMatchObject({ online: false, lastError: null });

    await d.http.post('/sync/v1/snapshot', { token: d.token, table: 'nope', limit: 10 });
    expect((await deviceList(w))[0]!.lastError).toMatchObject({ kind: 'snapshot', code: 'unknown_table', message: expect.stringContaining('nope') });
    await w.other.run(`UPDATE regions SET name = 'Changed' WHERE id = 1`);
    await d.sync();
    expect((await deviceList(w))[0]!.lastError).toBeNull();

    const ws = await w.sync.injectWS('/sync/v1/live', { headers: { authorization: `Bearer ${d.http.token()}` } });
    await new Promise((r) => setTimeout(r, 100));
    expect((await deviceList(w))[0]!.online).toBe(true);
    expect((await board(w)).devices.online).toBe(1);
    ws.terminate();
  });
});

describe('the dashboard', () => {
  it('counts the last day and lists what needs attention', async () => {
    const w = await world();
    const d = await w.device();
    await d.sync();
    let dto = await board(w);
    expect(dto.devices).toEqual({ total: 1, online: 0, syncedToday: 1, blocked: 0 });
    expect(dto.users).toEqual({ total: 1, disabled: 0 });
    expect(dto.last24h).toMatchObject({ syncs: 1, errors: 0, failedSignIns: 0 });
    expect(dto.problems).toEqual([]);
    expect(dto.conflicts).toBe(0);
    expect(dto.recentSyncs).toHaveLength(1);
    expect(dto.recentSyncs[0]).toMatchObject({ name: 'Test tablet', username: 'anna', synced: { profileName: 'Field service', version: 1 }, online: false, lastError: null });
    expect(dto.recentErrors).toEqual([]);
    expect(dto.profiles).toEqual([{ id: w.profile.id, name: 'Field service', version: 1, devices: 1, upToDate: 1 }]);
    expect(dto.database).toMatchObject({ state: 'connected', error: null, tracking: { tables: TRACKED.length, broken: 0 } });
    expect(dto.database.tracking!.version).toBeGreaterThan(0);

    // A new version: the device is behind until it synchronizes.
    await w.publish(TABLES.slice(0, 2));
    expect((await board(w)).profiles[0]).toMatchObject({ version: 2, devices: 1, upToDate: 0 });
    await d.sync();
    expect((await board(w)).profiles[0]).toMatchObject({ version: 2, upToDate: 1 });

    await deviceClient(w.sync, 'x').login('anna', 'nope-nope');
    await d.http.post('/sync/v1/snapshot', { token: d.token, table: 'nope', limit: 10 });
    // A table of the profile without tracking: its changes never reach devices.
    expect((await w.browser.post('/api/tracking/uninstall', { tables: [{ name: 'products' }], force: true })).statusCode).toBe(200);
    dto = await board(w);
    expect(dto.last24h).toMatchObject({ errors: 1, failedSignIns: 1 });
    expect(dto.problems).toEqual([
      { kind: 'device_errors', devices: 1, errors: 1 },
    ]);
    // Newest first; a failed sign-in is not tied to a device.
    expect(dto.recentErrors.map((e) => [e.code, e.deviceName])).toEqual([
      ['unknown_table', 'Test tablet'],
      ['wrong_login', ''],
    ]);
    expect(dto.recentSyncs[0]!.lastError).toMatchObject({ code: 'unknown_table' });
    expect(dto.database.tracking).toMatchObject({ tables: TRACKED.length - 1 });
  });
});

describe('pruning recorded deletes', () => {
  it('keeps deletes a device still has to pull, removes them once it has, and reloads a device that was away too long', async () => {
    const w = await world();
    const tablet = await w.device('tablet-1');
    const phone = await w.device('phone-1');
    await tablet.sync();
    await phone.sync();
    await w.other.run(`INSERT INTO products (sku, name, price, stock) VALUES ('TMP-1', 'Temporary', 1, 1), ('TMP-2', 'Temporary', 1, 1)`);
    await tablet.sync();
    await phone.sync();
    await w.other.run(`DELETE FROM products WHERE sku LIKE 'TMP-%'`);
    const prune = async () => (await w.browser.post('/api/tracking/prune')).json() as PruneResult;
    const tracked = async () => ((await w.browser.get('/api/tracking')).json() as TrackingOverview).tables.find((t) => t.name === 'products')!;
    expect((await tracked()).deletedRows).toBe(2);

    // Neither device has pulled the deletes.
    let result = await prune();
    expect(result).toMatchObject({ ok: true, removed: 0, oldestDevice: { name: 'Test tablet', username: 'anna' } });
    await tablet.sync();
    expect((await prune()).removed).toBe(0); // the phone still needs them

    // The phone has not synchronized for longer than TRACKING_KEEP_DAYS: it no longer holds them back.
    w.db.update(devices).set({ lastSyncAt: new Date(Date.now() - 31 * 86_400_000) }).where(eq(devices.clientId, 'phone-1')).run();
    result = await prune();
    expect(result).toMatchObject({ ok: true, removed: 2, upTo: tablet.cursor });
    expect((await tracked()).deletedRows).toBe(0);
    expect(((await w.browser.get('/api/tracking')).json() as TrackingOverview).prunedVersion).toBe(tablet.cursor);

    // Its old cursor cannot be continued: the pull asks for a handshake, which loads everything again.
    expect((await phone.http.post('/sync/v1/pull', { token: phone.token, cursor: phone.cursor, limit: 10 })).statusCode).toBe(409);
    const h = await phone.sync();
    expect(h.resnapshot).toEqual(['regions', 'customers', 'work_orders', 'products']);
    await w.expectInSync(phone);
    await w.expectInSync(tablet);
    expect((await board(w)).lastPrune).toMatchObject({ ok: true, removed: 2 });
  });

  it('prunes everything when no device synchronizes', async () => {
    const w = await world();
    await w.other.run(`DELETE FROM work_order_lines`);
    const [keep] = await w.other.column('SELECT id FROM work_orders ORDER BY id');
    await w.other.run('DELETE FROM work_orders WHERE id <> ?', keep);
    const version = await w.version();
    expect(await w.maintenance.pruneTracking()).toMatchObject({ ok: true, upTo: version, oldestDevice: null });
  });
});
