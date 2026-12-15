import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli';
import { loadConfig } from '../src/config';
import { openConfigDb } from '../src/db';
import { buildAdminApp } from '../src/admin-app';
import { createLogger } from '../src/logger';
import { TargetDb } from '../src/target/target-db';
import { client } from './helpers';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function fileConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-link-cli-'));
  dirs.push(dir);
  return loadConfig({ DATA_DIR: dir, LOG_LEVEL: 'silent' });
}

describe('cli', () => {
  it('does nothing without a command', async () => {
    expect(await runCli([], fileConfig())).toBe(false);
  });

  it('resets the admin password and signs out its sessions', async () => {
    const config = fileConfig();
    let db = openConfigDb(config.configDbPath);
    let admin = await buildAdminApp(config, db, new TargetDb(undefined, createLogger(config)), createLogger(config));
    const browser = client(admin);
    await browser.setup('admin', 'old-password');
    await admin.close();
    db.$client.close();

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runCli(['reset-admin-password'], config)).toBe(true);
    const password = /: (\S+)$/.exec(String(log.mock.calls[0]?.[0]))?.[1];
    expect(password).toBeTruthy();

    db = openConfigDb(config.configDbPath);
    admin = await buildAdminApp(config, db, new TargetDb(undefined, createLogger(config)), createLogger(config));
    const oldSession = await admin.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: browser.cookie() } });
    expect(oldSession.statusCode).toBe(401);
    expect((await client(admin).login('admin', 'old-password')).statusCode).toBe(401);
    expect((await client(admin).login('admin', password)).statusCode).toBe(200);
    await admin.close();
    db.$client.close();
  });

  it('refuses unknown commands', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await runCli(['nope'], fileConfig())).toBe(true);
    expect(process.exitCode).toBe(2);
    expect(error).toHaveBeenCalled();
  });
});
