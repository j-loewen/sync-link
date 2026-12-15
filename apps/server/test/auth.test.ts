import { afterEach, describe, expect, it } from 'vitest';
import { client, makeApps } from './helpers';

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function setUp() {
  const apps = await makeApps();
  close = apps.close;
  return apps;
}

describe('admin setup', () => {
  it('needs setup until the first admin exists, then never again', async () => {
    const { admin } = await setUp();
    const browser = client(admin);
    expect((await browser.get('/api/auth/status')).json()).toEqual({ needsSetup: true });

    const created = await browser.setup('admin');
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ username: 'admin' });
    expect((await browser.get('/api/auth/status')).json()).toEqual({ needsSetup: false });

    const second = await client(admin).setup('mallory');
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toBe('already_set_up');
  });

  it('lets only one of two simultaneous setups through', async () => {
    const { admin } = await setUp();
    const results = await Promise.all([client(admin).setup('first'), client(admin).setup('second')]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
  });

  it('signs the new admin in right away', async () => {
    const { admin } = await setUp();
    const browser = client(admin);
    await browser.setup();
    expect((await browser.get('/api/auth/me')).json()).toMatchObject({ username: 'admin' });
  });

  it('validates username and password', async () => {
    const { admin } = await setUp();
    expect((await client(admin).setup('a b', 'password123')).statusCode).toBe(400);
    expect((await client(admin).setup('admin', 'short')).statusCode).toBe(400);
  });
});

describe('admin sign-in', () => {
  it('signs in, ignores username case, and signs out', async () => {
    const { admin } = await setUp();
    await client(admin).setup();
    const browser = client(admin);
    expect((await browser.get('/api/auth/me')).statusCode).toBe(401);
    expect((await browser.login('ADMIN')).statusCode).toBe(200);
    expect((await browser.get('/api/auth/me')).statusCode).toBe(200);
    expect((await browser.post('/api/auth/logout')).statusCode).toBe(204);
    expect((await browser.get('/api/auth/me')).statusCode).toBe(401);
  });

  it('refuses a wrong password and an unknown user alike', async () => {
    const { admin } = await setUp();
    await client(admin).setup();
    const wrong = await client(admin).login('admin', 'wrong-password');
    const unknown = await client(admin).login('nobody', 'password123');
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json().error).toBe('wrong_login');
    expect(unknown.json().error).toBe('wrong_login');
  });

  it('needs the CSRF header on changes', async () => {
    const { admin } = await setUp();
    const res = await client(admin, { csrf: false }).setup();
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('csrf');
  });

  it('sets an HttpOnly, SameSite=Strict cookie', async () => {
    const { admin } = await setUp();
    const res = await client(admin).setup();
    const cookie = res.cookies.find((c) => c.name === 'sl_admin_sid');
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Strict', path: '/' });
  });

  it('rate-limits sign-in attempts', async () => {
    const { admin } = await setUp();
    await client(admin).setup();
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await client(admin).login('admin', 'wrong-password')).statusCode);
    expect(codes).toContain(429);
  });
});

describe('password change', () => {
  it('needs the current password and signs out other sessions', async () => {
    const { admin } = await setUp();
    const first = client(admin);
    await first.setup();
    const other = client(admin);
    await other.login();

    const wrong = await first.post('/api/auth/password', { currentPassword: 'nope', newPassword: 'new-password-1' });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error).toBe('wrong_password');

    const ok = await first.post('/api/auth/password', { currentPassword: 'password123', newPassword: 'new-password-1' });
    expect(ok.statusCode).toBe(204);
    expect((await first.get('/api/auth/me')).statusCode).toBe(200);
    expect((await other.get('/api/auth/me')).statusCode).toBe(401);
    expect((await client(admin).login('admin', 'new-password-1')).statusCode).toBe(200);
  });
});

describe('sync port', () => {
  it('has no admin API', async () => {
    const { sync } = await setUp();
    expect((await sync.inject({ method: 'GET', url: '/api/auth/status' })).statusCode).toBe(404);
  });
});
