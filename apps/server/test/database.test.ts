import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { DatabaseStatus, DbSchema } from '@sync-link/protocol';
import { client, makeApps } from './helpers';

const SAMPLE = fs.readFileSync(path.resolve(__dirname, '../../../samples/sample.sql'), 'utf8');

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-link-target-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createSample(file: string) {
  const db = new Database(file);
  db.exec(SAMPLE);
  db.close();
}

/** Apps with a signed-in admin. */
async function signedIn(env: Record<string, string> = {}) {
  const apps = await makeApps(env);
  cleanups.push(apps.close);
  const browser = client(apps.admin);
  await browser.setup();
  return { ...apps, browser };
}

describe('target database', () => {
  it('runs without one when DB_TYPE is not set', async () => {
    const { browser } = await signedIn();
    expect((await browser.get('/api/database')).json()).toMatchObject({ state: 'not_configured', type: null });
    const schema = await browser.get('/api/database/schema');
    expect(schema.statusCode).toBe(503);
    expect(schema.json().error).toBe('db_not_configured');
  });

  it('reports configuration errors instead of failing to start', async () => {
    const unknown = await signedIn({ DB_TYPE: 'cobol-db' });
    expect((await unknown.browser.get('/api/database')).json()).toMatchObject({ state: 'error', error: expect.stringContaining('not supported') });
    const noFile = await signedIn({ DB_TYPE: 'sqlite' });
    expect((await noFile.browser.get('/api/database')).json()).toMatchObject({ state: 'error', error: expect.stringContaining('DB_FILE') });
  });

  it('reports a missing file, and connects once it exists', async () => {
    const file = path.join(tempDir(), 'business.db');
    const { browser } = await signedIn({ DB_TYPE: 'sqlite', DB_FILE: file });
    const missing = (await browser.get('/api/database')).json() as DatabaseStatus;
    expect(missing).toMatchObject({ state: 'error', type: 'sqlite', target: file });
    expect(missing.error).toContain('does not exist');
    expect(fs.existsSync(file)).toBe(false);

    createSample(file);
    const checked = (await browser.post('/api/database/check')).json() as DatabaseStatus;
    expect(checked).toMatchObject({ state: 'connected', error: null });
    expect(checked.serverVersion).toMatch(/^SQLite /);
  });

  it('returns the schema of the target database', async () => {
    const file = path.join(tempDir(), 'business.db');
    createSample(file);
    const { browser } = await signedIn({ DB_TYPE: 'sqlite', DB_FILE: file });
    const res = await browser.get('/api/database/schema');
    expect(res.statusCode).toBe(200);
    const schema = res.json() as DbSchema;
    expect(schema.tables.map((t) => t.name)).toContain('work_orders');
    expect(schema.tables.find((t) => t.name === 'audit_log')?.primaryKey).toEqual([]);
  });

  it('is for signed-in admins only', async () => {
    const file = path.join(tempDir(), 'business.db');
    createSample(file);
    const { admin } = await signedIn({ DB_TYPE: 'sqlite', DB_FILE: file });
    const stranger = client(admin);
    expect((await stranger.get('/api/database')).statusCode).toBe(401);
    expect((await stranger.get('/api/database/schema')).statusCode).toBe(401);
    expect((await stranger.post('/api/database/check')).statusCode).toBe(401);
  });
});
