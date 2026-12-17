import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { describe, expect, it } from 'vitest';
import { LIVE_CLOSE, type DeviceDto, type LiveServerMessage } from '@sync-link/protocol';
import { CUSTOMERS, LINES, REGIONS, WORK_ORDERS, world, type World } from './sync-world';
import { client, deviceClient, makeApps } from './helpers';

/** A live connection as a test sees it: the messages so far and how it ended. */
async function connect(sync: FastifyInstance, token?: string) {
  const messages: LiveServerMessage[] = [];
  let closed: { code: number; reason: string } | undefined;
  // Listeners go on before the connection opens: hello may come right away.
  const listen = (ws: WebSocket) => {
    ws.on('message', (data) => messages.push(JSON.parse(data.toString()) as LiveServerMessage));
    ws.on('close', (code, reason) => {
      closed = { code, reason: reason.toString() };
    });
  };
  const ws: WebSocket = await sync.injectWS('/sync/v1/live', token ? { headers: { authorization: `Bearer ${token}` } } : {}, { onInit: listen });
  const waitFor = async <T>(fn: () => T | undefined, what: string, ms = 3000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const value = fn();
      if (value !== undefined) return value;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}; got ${JSON.stringify(messages)}, closed ${JSON.stringify(closed)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  let seen = 0;
  return {
    ws,
    messages,
    send: (message: unknown) => ws.send(typeof message === 'string' ? message : JSON.stringify(message)),
    /** The next message not looked at yet. */
    next: async () => {
      const m = await waitFor(() => messages[seen], 'a message');
      seen++;
      return m;
    },
    /** Asserts that nothing arrives for a while (longer than a few polls). */
    quiet: async (ms = 400) => {
      await new Promise((r) => setTimeout(r, ms));
      expect(messages.slice(seen)).toEqual([]);
    },
    closed: () => waitFor(() => closed, 'the connection to close'),
  };
}

const POLL = { LIVE_POLL_SECONDS: '0.1' };

/** anna's device signed in, with an open live connection that got its hello. */
async function online(w: World, clientId = 'tablet-1') {
  const device = await w.device(clientId);
  const live = await connect(w.sync, device.http.token());
  expect(await live.next()).toMatchObject({ type: 'hello', protocolVersion: expect.any(Number) });
  return { device, live };
}

const deviceId = async (w: World, clientId: string) =>
  ((await w.browser.get('/api/devices')).json() as DeviceDto[]).find((d) => d.clientId === clientId)!.id;

describe('live notifications: connecting', () => {
  it('signs in with the Authorization header, says hello and answers pings', async () => {
    const w = await world({ env: POLL });
    const { live } = await online(w);
    const hello = live.messages[0] as Extract<LiveServerMessage, { type: 'hello' }>;
    expect(Math.abs(Date.parse(hello.serverTime) - Date.now())).toBeLessThan(5000);
    live.send({ type: 'ping' });
    expect(await live.next()).toEqual({ type: 'pong' });
    expect(w.live.size).toBe(1);
  });

  it('signs in with a first message (browsers cannot send headers)', async () => {
    const w = await world({ env: POLL });
    const device = await w.device();
    const live = await connect(w.sync);
    live.send({ type: 'auth', token: device.http.token() });
    expect(await live.next()).toMatchObject({ type: 'hello' });
  });

  it('refuses bad tokens, late sign-ins and messages it does not know', async () => {
    const w = await world({ env: POLL, live: { authTimeoutMs: 100 } });
    const device = await w.device();

    const header = await connect(w.sync, 'not-a-token');
    expect(await header.closed()).toEqual({ code: LIVE_CLOSE.invalidToken, reason: 'invalid_token' });

    const message = await connect(w.sync);
    message.send({ type: 'auth', token: 'not-a-token' });
    expect(await message.closed()).toEqual({ code: LIVE_CLOSE.invalidToken, reason: 'invalid_token' });

    const late = await connect(w.sync);
    expect(await late.closed()).toEqual({ code: LIVE_CLOSE.authTimeout, reason: 'auth_timeout' });

    const garbage = await connect(w.sync, device.http.token());
    await garbage.next();
    garbage.send('{not json');
    expect(await garbage.closed()).toEqual({ code: LIVE_CLOSE.badMessage, reason: 'bad_message' });

    const again = await connect(w.sync, device.http.token());
    await again.next();
    again.send({ type: 'auth', token: device.http.token() });
    expect((await again.closed()).code).toBe(LIVE_CLOSE.badMessage);
    expect(w.live.size).toBe(0);
  });

  it('keeps one connection per device: a new one replaces the old', async () => {
    const w = await world({ env: POLL });
    const { device, live: first } = await online(w);
    const second = await connect(w.sync, device.http.token());
    expect(await second.next()).toMatchObject({ type: 'hello' });
    expect(await first.closed()).toEqual({ code: LIVE_CLOSE.replaced, reason: 'replaced' });
    expect(w.live.size).toBe(1);
  });

  it('exists on the sync port only', async () => {
    const w = await world({ env: POLL });
    expect((await w.admin.inject({ method: 'GET', url: '/sync/v1/live' })).statusCode).toBe(404);
    // A plain request (no upgrade) gets no WebSocket.
    expect((await w.sync.inject({ method: 'GET', url: '/sync/v1/live' })).statusCode).not.toBe(200);
  });
});

describe('live notifications: changes', () => {
  it('tells devices when another application changes a table they get', async () => {
    // products is tracked but not in the profile.
    const w = await world({ env: POLL, tables: [REGIONS, CUSTOMERS, WORK_ORDERS, LINES] });
    const { live } = await online(w);
    await live.quiet();

    await w.other.run('UPDATE products SET stock = stock + 1');
    await live.quiet();

    await w.other.run('UPDATE regions SET name = name || ? WHERE id = 1', '!');
    expect(await live.next()).toEqual({ type: 'sync', reason: 'changes' });
    // Once per change, not again.
    await live.quiet();
  });

  it('does not tell a device about its own changes, but its other devices', async () => {
    const w = await world({ env: POLL });
    const a = await online(w, 'tablet-1');
    const b = await online(w, 'phone-1');
    await a.device.sync();
    const customer = a.device.rows().customers![0]!;
    a.device.update('customers', customer, { name: 'Changed on the tablet' });
    await a.device.pushAll();
    expect(a.device.pushes.at(-1)!.results[0]!.status).toBe('applied');

    expect(await b.live.next()).toEqual({ type: 'sync', reason: 'changes' });
    await a.live.quiet();
  });
});

describe('live notifications: filters that depend on more than the row', () => {
  it('tells devices when another table gives them other rows', async () => {
    // technicians is neither in the profile nor tracked: nothing records its changes.
    const regions = { ...REGIONS, filter: 'id IN (SELECT region_id FROM technicians WHERE login = {{user.username}})' };
    const w = await world({ env: POLL, live: { checkMs: 100 }, tables: [regions, CUSTOMERS] });
    const { device, live } = await online(w);
    await device.sync();
    await live.quiet();

    await w.other.run('UPDATE technicians SET region_id = 2 WHERE id = 1');
    expect(await live.next()).toEqual({ type: 'sync', reason: 'changes' });
    // Once, also before the device synchronized.
    await live.quiet();
    await device.sync();
    expect(device.rows().regions?.map((r) => r.id)).toEqual([2]);
    await live.quiet();

    await w.other.run('UPDATE technicians SET region_id = 1 WHERE id = 1');
    expect(await live.next()).toEqual({ type: 'sync', reason: 'changes' });
  });
});

describe('live notifications: admin changes', () => {
  it('tells the users of a profile about a new version', async () => {
    const w = await world({ env: POLL });
    const { live } = await online(w);
    const other = await online(w, 'phone-1');
    const second = (await w.browser.post('/api/profiles', { name: 'Other' })).json() as { id: string };
    await w.publish([REGIONS], second.id);
    await live.quiet();

    await w.publish([REGIONS, CUSTOMERS]);
    expect(await live.next()).toEqual({ type: 'sync', reason: 'profile' });
    expect(await other.live.next()).toEqual({ type: 'sync', reason: 'profile' });
  });

  it('tells devices when the user, the variables or the tracking change', async () => {
    const w = await world({ env: POLL });
    const { live } = await online(w);

    expect((await w.browser.patch(`/api/users/${w.anna.id}`, { variables: { region_id: 2 } })).statusCode).toBe(200);
    expect(await live.next()).toEqual({ type: 'sync', reason: 'profile' });

    expect((await w.browser.put('/api/variables', [{ name: 'region_id', type: 'number' }])).statusCode).toBe(200);
    expect(await live.next()).toEqual({ type: 'sync', reason: 'profile' });

    // Repairing tracking records the table anew.
    expect((await w.browser.post('/api/tracking/install', { tables: [{ name: 'customers' }] })).statusCode).toBe(200);
    expect(await live.next()).toEqual({ type: 'sync', reason: 'profile' });
    await live.quiet();
  });

  it('notices tracking that was removed and installed again outside sync-link', async () => {
    const w = await world({ env: POLL });
    const { live } = await online(w);
    await w.other.run(`UPDATE ${w.other.meta('_sl_meta')} SET "value" = 'another-installation' WHERE "key" = 'installation_id'`);
    expect(await live.next()).toEqual({ type: 'sync', reason: 'profile' });
  });

  it('disconnects blocked and revoked devices and disabled or deleted users', async () => {
    const w = await world({ env: POLL });

    const blocked = await online(w, 'tablet-1');
    expect((await w.browser.patch(`/api/devices/${await deviceId(w, 'tablet-1')}`, { blocked: true })).statusCode).toBe(200);
    expect(await blocked.live.closed()).toEqual({ code: LIVE_CLOSE.forbidden, reason: 'device_blocked' });

    const revoked = await online(w, 'tablet-2');
    expect((await w.browser.delete(`/api/devices/${await deviceId(w, 'tablet-2')}`)).statusCode).toBe(204);
    expect(await revoked.live.closed()).toEqual({ code: LIVE_CLOSE.invalidToken, reason: 'invalid_token' });

    const signedOut = await online(w, 'tablet-3');
    expect((await signedOut.device.http.post('/sync/v1/logout')).statusCode).toBe(204);
    expect((await signedOut.live.closed()).code).toBe(LIVE_CLOSE.invalidToken);

    // Signing in again gives a new token: the connection with the old one ends.
    const relogin = await online(w, 'tablet-4');
    expect((await deviceClient(w.sync, 'tablet-4').login('anna')).statusCode).toBe(200);
    expect((await relogin.live.closed()).code).toBe(LIVE_CLOSE.invalidToken);

    const disabled = await online(w, 'tablet-5');
    expect((await w.browser.patch(`/api/users/${w.anna.id}`, { enabled: false })).statusCode).toBe(200);
    expect(await disabled.live.closed()).toEqual({ code: LIVE_CLOSE.forbidden, reason: 'user_disabled' });
    expect((await w.browser.patch(`/api/users/${w.anna.id}`, { enabled: true })).statusCode).toBe(200);

    const deleted = await online(w, 'tablet-6');
    expect((await w.browser.delete(`/api/users/${w.anna.id}`)).statusCode).toBe(204);
    expect((await deleted.live.closed()).code).toBe(LIVE_CLOSE.invalidToken);
    expect(w.live.size).toBe(0);
  });
});

describe('live notifications: without a database, and on shutdown', () => {
  it('says hello without a target database and closes connections when the server stops', async () => {
    const apps = await makeApps(POLL);
    const browser = client(apps.admin);
    await browser.setup();
    await browser.post('/api/users', { username: 'bob', password: 'password123', variables: {} });
    const http = deviceClient(apps.sync);
    expect((await http.login('bob')).statusCode).toBe(200);
    const live = await connect(apps.sync, http.token());
    expect(await live.next()).toMatchObject({ type: 'hello' });
    await apps.close();
    expect(await live.closed()).toEqual({ code: 1001, reason: 'shutting_down' });
  });
});
