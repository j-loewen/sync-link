import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { CSRF_HEADER, CSRF_HEADER_VALUE } from '@sync-link/protocol';
import { buildAdminApp } from '../src/admin-app';
import { SESSION_COOKIE } from '../src/auth/sessions';
import { loadConfig } from '../src/config';
import { openConfigDb } from '../src/db';
import { createLogger } from '../src/logger';
import { LiveHub, type LiveOptions } from '../src/live/hub';
import { Maintenance } from '../src/services/maintenance';
import { UserSource } from '../src/services/user-source';
import { buildSyncApp } from '../src/sync-app';
import { TargetDb } from '../src/target/target-db';

/** Both apps on one in-memory config DB; use app.inject() on them. */
export async function makeApps(env: Record<string, string> = {}, liveOptions: Partial<LiveOptions> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-link-test-'));
  const config = loadConfig({ CONFIG_DB_PATH: ':memory:', DATA_DIR: dataDir, LOG_LEVEL: 'silent', ...env });
  const db = openConfigDb(config.configDbPath);
  const log = createLogger(config);
  const target = new TargetDb(config.targetDb, log);
  await target.check();
  const live = new LiveHub(db, target, log, { pollMs: config.livePollMs, checkMs: config.liveCheckMs, ...liveOptions });
  const userSource = new UserSource(db, target, live, log);
  const maintenance = new Maintenance(db, target, config, log);
  const admin = await buildAdminApp(config, db, target, log, { live, userSource, maintenance });
  const sync = await buildSyncApp(config, db, target, log, { live, userSource, maintenance });
  const close = async () => {
    userSource.stop();
    await Promise.all([admin.close(), sync.close()]);
    await target.close();
    db.$client.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return { admin, sync, db, config, target, live, userSource, maintenance, close };
}

/** A browser-like client of the admin port: keeps its session cookie and sends the CSRF header. */
export function client(app: FastifyInstance, opts: { csrf?: boolean } = {}) {
  let cookie: string | undefined;
  async function request(method: InjectOptions['method'], url: string, payload?: unknown) {
    const res = await app.inject({
      method,
      url,
      payload: payload as InjectOptions['payload'],
      headers: { ...(opts.csrf !== false && { [CSRF_HEADER]: CSRF_HEADER_VALUE }), ...(cookie && { cookie }) },
    });
    const set = res.cookies.find((c) => c.name === SESSION_COOKIE);
    if (set) cookie = set.value ? `${SESSION_COOKIE}=${set.value}` : undefined;
    return res;
  }
  return {
    cookie: () => cookie,
    get: (url: string) => request('GET', url),
    post: (url: string, body?: unknown) => request('POST', url, body),
    put: (url: string, body?: unknown) => request('PUT', url, body),
    patch: (url: string, body?: unknown) => request('PATCH', url, body),
    delete: (url: string) => request('DELETE', url),
    setup: (username = 'admin', password = 'password123') => request('POST', '/api/auth/setup', { username, password }),
    login: (username = 'admin', password = 'password123') => request('POST', '/api/auth/login', { username, password }),
  };
}

/** A device of the sync port: signs in with a user's credentials, then sends its token. */
export function deviceClient(sync: FastifyInstance, deviceId = 'device-1', deviceName = 'Test tablet') {
  let token: string | undefined;
  async function request(method: InjectOptions['method'], url: string, payload?: unknown) {
    return sync.inject({ method, url, payload: payload as InjectOptions['payload'], headers: token ? { authorization: `Bearer ${token}` } : {} });
  }
  return {
    token: () => token,
    setToken: (t: string | undefined) => {
      token = t;
    },
    get: (url: string) => request('GET', url),
    post: (url: string, body?: unknown) => request('POST', url, body),
    login: async (username: string, password = 'password123', extra: Record<string, unknown> = {}) => {
      const res = await request('POST', '/sync/v1/login', { username, password, deviceId, deviceName, platform: 'test', ...extra });
      if (res.statusCode === 200) token = (res.json() as { token: string }).token;
      return res;
    },
  };
}
