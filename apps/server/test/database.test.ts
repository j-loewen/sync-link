import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { DatabaseStatus, DbSchema } from '@sync-link/protocol';
import { createTestTarget, mssqlServer, mysqlServer, oracleServer, pgServer } from '../../../packages/dialects/test/targets';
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

describe('target database: PostgreSQL', () => {
  it('reports a server it cannot reach, with what to check', async () => {
    const { browser } = await signedIn({ DB_TYPE: 'postgres', DB_HOST: '127.0.0.1', DB_PORT: '1', DB_NAME: 'erp', DB_PASSWORD: 'secret' });
    const status = (await browser.get('/api/database')).json() as DatabaseStatus;
    expect(status).toMatchObject({ state: 'error', type: 'postgres', target: '127.0.0.1:1/erp' });
    expect(status.error).toMatch(/DB_HOST/);
    expect(JSON.stringify(status)).not.toContain('secret');
  });

  it.skipIf(!pgServer())('connects, and returns the tables of every schema', async () => {
    const target = await createTestTarget({ type: 'postgres', extraSql: 'CREATE SCHEMA billing; CREATE TABLE billing.invoices (no int PRIMARY KEY);' });
    cleanups.push(target.close);
    const { browser } = await signedIn(target.env);
    const status = (await browser.get('/api/database')).json() as DatabaseStatus;
    expect(status).toMatchObject({ state: 'connected', type: 'postgres', error: null });
    expect(status.serverVersion).toMatch(/^PostgreSQL \d+/);
    const schema = (await browser.get('/api/database/schema')).json() as DbSchema;
    expect(schema.tables.map((t) => `${t.schema}.${t.name}`)).toEqual(expect.arrayContaining(['billing.invoices', 'public.work_orders']));
  });
});

describe('target database: MySQL and MariaDB', () => {
  it('reports a server it cannot reach, with what to check', async () => {
    const { browser } = await signedIn({ DB_TYPE: 'mariadb', DB_HOST: '127.0.0.1', DB_PORT: '1', DB_NAME: 'erp', DB_PASSWORD: 'secret' });
    const status = (await browser.get('/api/database')).json() as DatabaseStatus;
    expect(status).toMatchObject({ state: 'error', type: 'mysql', target: '127.0.0.1:1/erp' });
    expect(status.error).toMatch(/DB_HOST/);
    expect(JSON.stringify(status)).not.toContain('secret');
  });

  it.skipIf(!mysqlServer())('connects, and returns the tables of the database', async () => {
    const target = await createTestTarget({ type: 'mysql' });
    cleanups.push(target.close);
    const { browser } = await signedIn(target.env);
    const status = (await browser.get('/api/database')).json() as DatabaseStatus;
    expect(status).toMatchObject({ state: 'connected', type: 'mysql', error: null });
    expect(status.serverVersion).toMatch(/^(MySQL|MariaDB) \d+/);
    const schema = (await browser.get('/api/database/schema')).json() as DbSchema;
    expect(schema.tables.map((t) => `${t.schema}.${t.name}`)).toEqual(expect.arrayContaining(['null.customers', 'null.work_orders']));
  });
});

describe('target database: SQL Server', () => {
  it('reports a server it cannot reach, with what to check', async () => {
    const { browser } = await signedIn({ DB_TYPE: 'mssql', DB_HOST: '127.0.0.1', DB_PORT: '1', DB_NAME: 'erp', DB_PASSWORD: 'secret' });
    const status = (await browser.get('/api/database')).json() as DatabaseStatus;
    expect(status).toMatchObject({ state: 'error', type: 'mssql', target: '127.0.0.1:1/erp' });
    expect(status.error).toMatch(/DB_HOST/);
    expect(JSON.stringify(status)).not.toContain('secret');
  });

  it.skipIf(!mssqlServer())('connects, and returns the tables of the database', async () => {
    const target = await createTestTarget({ type: 'mssql', extraSql: 'EXEC (\'CREATE SCHEMA billing\'); CREATE TABLE billing.invoices (no int PRIMARY KEY);' });
    cleanups.push(target.close);
    const { browser } = await signedIn(target.env);
    const status = (await browser.get('/api/database')).json() as DatabaseStatus;
    expect(status).toMatchObject({ state: 'connected', type: 'mssql', error: null });
    expect(status.serverVersion).toMatch(/^(SQL Server|Azure SQL)/);
    const schema = (await browser.get('/api/database/schema')).json() as DbSchema;
    expect(schema.tables.map((t) => `${t.schema}.${t.name}`)).toEqual(expect.arrayContaining(['billing.invoices', 'dbo.work_orders']));
  });
});

describe('target database: Oracle', () => {
  it('reports a server it cannot reach, with what to check', async () => {
    const { browser } = await signedIn({ DB_TYPE: 'oracle', DB_HOST: '127.0.0.1', DB_PORT: '1', DB_NAME: 'FREEPDB1', DB_USER: 'erp', DB_PASSWORD: 'secret' });
    const status = (await browser.get('/api/database')).json() as DatabaseStatus;
    expect(status).toMatchObject({ state: 'error', type: 'oracle', target: '127.0.0.1:1/FREEPDB1' });
    expect(status.error).toMatch(/DB_HOST/);
    expect(JSON.stringify(status)).not.toContain('secret');
  });

  it.skipIf(!oracleServer())("connects, and returns the tables of the user's schema", async () => {
    const target = await createTestTarget({ type: 'oracle' });
    cleanups.push(target.close);
    const { browser } = await signedIn(target.env);
    const status = (await browser.get('/api/database')).json() as DatabaseStatus;
    expect(status).toMatchObject({ state: 'connected', type: 'oracle', error: null });
    expect(status.serverVersion).toMatch(/^Oracle Database \d+/);
    const schema = (await browser.get('/api/database/schema')).json() as DbSchema;
    expect(schema.tables.map((t) => `${t.schema}.${t.name}`)).toEqual(expect.arrayContaining(['null.customers', 'null.work_orders']));
  });
});
