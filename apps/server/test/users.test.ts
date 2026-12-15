import { afterEach, describe, expect, it } from 'vitest';
import type { DeviceDto, SyncUserDto } from '@sync-link/protocol';
import { client, deviceClient, makeApps } from './helpers';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function signedIn() {
  const apps = await makeApps();
  cleanups.push(apps.close);
  const browser = client(apps.admin);
  await browser.setup();
  return { ...apps, browser };
}

const VARS = [
  { name: 'region_id', type: 'number', description: 'Region the user works in' },
  { name: 'is_lead', type: 'boolean' },
  { name: 'team', type: 'string' },
];

describe('user variables', () => {
  it('are defined as a list and keep their order', async () => {
    const { browser } = await signedIn();
    const res = await browser.put('/api/variables', VARS);
    expect(res.statusCode).toBe(200);
    expect(((await browser.get('/api/variables')).json() as { name: string }[]).map((v) => v.name)).toEqual(['region_id', 'is_lead', 'team']);
  });

  it('refuses bad, built-in and duplicate names', async () => {
    const { browser } = await signedIn();
    expect((await browser.put('/api/variables', [{ name: '1st', type: 'string' }])).statusCode).toBe(400);
    expect((await browser.put('/api/variables', [{ name: 'username', type: 'string' }])).statusCode).toBe(400);
    expect((await browser.put('/api/variables', [{ name: 'a', type: 'string' }, { name: 'A', type: 'number' }])).statusCode).toBe(400);
  });

  it('drop the values of removed variables and of changed types', async () => {
    const { browser } = await signedIn();
    await browser.put('/api/variables', VARS);
    const user = (await browser.post('/api/users', { username: 'anna', password: 'password123', variables: { region_id: 1, team: 'A', is_lead: true } })).json() as SyncUserDto;
    await browser.put('/api/variables', [VARS[0], { name: 'team', type: 'number' }]);
    expect(((await browser.get(`/api/users/${user.id}`)).json() as SyncUserDto).variables).toEqual({ region_id: 1 });
  });
});

describe('sync users', () => {
  it('are created, listed, updated and deleted', async () => {
    const { browser } = await signedIn();
    await browser.put('/api/variables', VARS);
    const created = await browser.post('/api/users', { username: 'anna', displayName: 'Anna Berg', password: 'password123', variables: { region_id: 1, team: null } });
    expect(created.statusCode).toBe(201);
    const anna = created.json() as SyncUserDto;
    expect(anna).toMatchObject({ username: 'anna', displayName: 'Anna Berg', enabled: true, variables: { region_id: 1 }, deviceCount: 0, lastSeenAt: null });

    const updated = await browser.patch(`/api/users/${anna.id}`, { displayName: 'Anna B.', enabled: false, variables: { region_id: 2, is_lead: true } });
    expect(updated.json()).toMatchObject({ displayName: 'Anna B.', enabled: false, variables: { region_id: 2, is_lead: true } });

    expect(((await browser.get('/api/users')).json() as SyncUserDto[]).map((u) => u.username)).toEqual(['anna']);
    expect((await browser.delete(`/api/users/${anna.id}`)).statusCode).toBe(204);
    expect((await browser.get(`/api/users/${anna.id}`)).statusCode).toBe(404);
  });

  it('never return password hashes', async () => {
    const { browser } = await signedIn();
    const res = await browser.post('/api/users', { username: 'anna', password: 'password123' });
    expect(res.body).not.toContain('argon2');
    expect(res.json()).not.toHaveProperty('passwordHash');
  });

  it('have unique usernames, ignoring case', async () => {
    const { browser } = await signedIn();
    await browser.post('/api/users', { username: 'anna', password: 'password123' });
    const dup = await browser.post('/api/users', { username: 'ANNA', password: 'password123' });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error).toBe('username_taken');
  });

  it('only take values of defined variables, of the right type', async () => {
    const { browser } = await signedIn();
    await browser.put('/api/variables', VARS);
    const unknown = await browser.post('/api/users', { username: 'anna', password: 'password123', variables: { color: 'red' } });
    expect(unknown.json().error).toBe('unknown_variable');
    const wrongType = await browser.post('/api/users', { username: 'anna', password: 'password123', variables: { region_id: 'north' } });
    expect(wrongType.json().error).toBe('variable_type');
  });

  it('are for the admin only', async () => {
    const { admin } = await signedIn();
    const stranger = client(admin);
    expect((await stranger.get('/api/users')).statusCode).toBe(401);
    expect((await stranger.get('/api/devices')).statusCode).toBe(401);
    expect((await stranger.put('/api/variables', [])).statusCode).toBe(401);
  });
});

describe('devices', () => {
  async function withUser() {
    const apps = await signedIn();
    const anna = (await apps.browser.post('/api/users', { username: 'anna', displayName: 'Anna', password: 'password123' })).json() as SyncUserDto;
    return { ...apps, anna };
  }

  it('sign in and get a token that identifies them', async () => {
    const { sync, browser, anna } = await withUser();
    const tablet = deviceClient(sync, 'install-abc', "Anna's tablet");
    const res = await tablet.login('Anna');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ device: { name: "Anna's tablet" }, user: { id: anna.id, username: 'anna', displayName: 'Anna' } });
    expect((await tablet.get('/sync/v1/me')).json()).toMatchObject({ user: { username: 'anna' } });

    const listed = (await browser.get('/api/devices')).json() as DeviceDto[];
    expect(listed).toEqual([expect.objectContaining({ clientId: 'install-abc', name: "Anna's tablet", platform: 'test', username: 'anna', blocked: false })]);
    expect(listed[0]?.lastSeenAt).not.toBeNull();
    expect((await browser.get(`/api/users/${anna.id}`)).json()).toMatchObject({ deviceCount: 1 });
  });

  it('refuse wrong passwords and unknown users alike', async () => {
    const { sync } = await withUser();
    const wrong = await deviceClient(sync).login('anna', 'wrong-password');
    const unknown = await deviceClient(sync).login('nobody');
    expect([wrong.statusCode, unknown.statusCode]).toEqual([401, 401]);
    expect([wrong.json().error, unknown.json().error]).toEqual(['wrong_login', 'wrong_login']);
  });

  it('get a new token when signing in again; the old one stops working', async () => {
    const { sync, browser } = await withUser();
    const tablet = deviceClient(sync, 'install-abc');
    await tablet.login('anna');
    const first = tablet.token();
    await tablet.login('anna');
    expect(tablet.token()).not.toBe(first);
    expect((await browser.get('/api/devices')).json()).toHaveLength(1);
    const old = deviceClient(sync);
    old.setToken(first);
    expect((await old.get('/sync/v1/me')).statusCode).toBe(401);
  });

  it('can be blocked: refused now and when signing in again, until unblocked', async () => {
    const { sync, browser } = await withUser();
    const tablet = deviceClient(sync, 'install-abc');
    await tablet.login('anna');
    const [device] = (await browser.get('/api/devices')).json() as DeviceDto[];
    expect((await browser.patch(`/api/devices/${device!.id}`, { blocked: true })).json()).toMatchObject({ blocked: true });

    const refused = await tablet.get('/sync/v1/me');
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toBe('device_blocked');
    expect((await tablet.login('anna')).json().error).toBe('device_blocked');
    // Another installation of the same user is not affected.
    expect((await deviceClient(sync, 'install-other').login('anna')).statusCode).toBe(200);

    await browser.patch(`/api/devices/${device!.id}`, { blocked: false });
    expect((await tablet.login('anna')).statusCode).toBe(200);
  });

  it('can be revoked: the token stops working, signing in again works', async () => {
    const { sync, browser } = await withUser();
    const tablet = deviceClient(sync);
    await tablet.login('anna');
    const [device] = (await browser.get('/api/devices')).json() as DeviceDto[];
    expect((await browser.delete(`/api/devices/${device!.id}`)).statusCode).toBe(204);
    expect((await tablet.get('/sync/v1/me')).json().error).toBe('invalid_token');
    expect((await tablet.login('anna')).statusCode).toBe(200);
  });

  it('of a disabled user can neither sync nor sign in', async () => {
    const { sync, browser, anna } = await withUser();
    const tablet = deviceClient(sync);
    await tablet.login('anna');
    await browser.patch(`/api/users/${anna.id}`, { enabled: false });
    expect((await tablet.get('/sync/v1/me')).json().error).toBe('user_disabled');
    expect((await deviceClient(sync, 'other').login('anna')).json().error).toBe('user_disabled');
  });

  it('go away with their user', async () => {
    const { sync, browser, anna } = await withUser();
    const tablet = deviceClient(sync);
    await tablet.login('anna');
    await browser.delete(`/api/users/${anna.id}`);
    expect((await tablet.get('/sync/v1/me')).statusCode).toBe(401);
    expect((await browser.get('/api/devices')).json()).toEqual([]);
  });

  it('sign out with their token', async () => {
    const { sync, browser } = await withUser();
    const tablet = deviceClient(sync);
    await tablet.login('anna');
    expect((await tablet.post('/sync/v1/logout')).statusCode).toBe(204);
    expect((await tablet.get('/sync/v1/me')).statusCode).toBe(401);
    expect((await browser.get('/api/devices')).json()).toEqual([]);
  });

  it('need a token', async () => {
    const { sync } = await withUser();
    const res = await sync.inject({ method: 'GET', url: '/sync/v1/me' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe('invalid_token');
  });

  it('rate-limit sign-in per user and address', async () => {
    const { sync } = await withUser();
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await deviceClient(sync).login('anna', 'wrong-password')).statusCode);
    expect(codes).toContain(429);
    // Another user from the same address is not affected.
    expect((await deviceClient(sync).login('someone-else', 'x')).statusCode).toBe(401);
  });
});
