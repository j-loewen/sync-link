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
