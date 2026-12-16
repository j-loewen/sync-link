import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { adminHealthSchema, syncHealthSchema } from '@sync-link/protocol';
import { makeApps } from './helpers';

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

describe('health', () => {
  it('answers on the admin port', async () => {
    const apps = await makeApps();
    close = apps.close;
    const res = await apps.admin.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(adminHealthSchema.parse(res.json())).toEqual({ ok: true, app: 'sync-link' });
  });

  it('answers on the sync port with the protocol versions', async () => {
    const apps = await makeApps();
    close = apps.close;
    const res = await apps.sync.inject({ method: 'GET', url: '/sync/health' });
    expect(res.statusCode).toBe(200);
    expect(syncHealthSchema.parse(res.json()).protocolVersions).toContain(1);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('keeps the two APIs apart', async () => {
    const apps = await makeApps();
    close = apps.close;
    expect((await apps.admin.inject({ method: 'GET', url: '/sync/health' })).statusCode).toBe(404);
    expect((await apps.sync.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(404);
  });

  it('lets apps in a browser or WebView call the sync API (CORS), not the admin API', async () => {
    const apps = await makeApps();
    close = apps.close;
    const preflight = { method: 'OPTIONS' as const, url: '/sync/v1/login', headers: { origin: 'https://localhost', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } };
    const res = await apps.sync.inject(preflight);
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.headers['access-control-allow-headers']).toBe('Authorization, Content-Type');
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    const health = await apps.sync.inject({ method: 'GET', url: '/sync/health', headers: { origin: 'app://localhost' } });
    expect(health.headers['access-control-allow-origin']).toBe('*');
    // The admin API: same-origin only (its session is a cookie).
    expect((await apps.admin.inject({ ...preflight, url: '/api/auth/login' })).headers['access-control-allow-origin']).toBeUndefined();
  });

  it('allows only the listed origins when SYNC_CORS_ORIGINS is set', async () => {
    const apps = await makeApps({ SYNC_CORS_ORIGINS: 'https://localhost' });
    close = apps.close;
    const get = (origin: string) => apps.sync.inject({ method: 'GET', url: '/sync/health', headers: { origin } });
    const ok = await get('https://localhost');
    expect(ok.headers['access-control-allow-origin']).toBe('https://localhost');
    expect(ok.headers.vary).toContain('Origin');
    expect((await get('https://evil.example')).headers['access-control-allow-origin']).toBeUndefined();
    const refused = await apps.sync.inject({ method: 'OPTIONS', url: '/sync/v1/login', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    expect(refused.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('serves the web app with an SPA fallback when a build is present', async () => {
    const web = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-link-web-'));
    fs.writeFileSync(path.join(web, 'index.html'), '<!doctype html><title>x</title>');
    const apps = await makeApps({ WEB_DIST: web });
    close = async () => {
      await apps.close();
      fs.rmSync(web, { recursive: true, force: true });
    };
    const res = await apps.admin.inject({ method: 'GET', url: '/some/client/route' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
    expect((await apps.admin.inject({ method: 'GET', url: '/api/nope' })).statusCode).toBe(404);
  });
});
