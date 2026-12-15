import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildAdminApp } from '../src/admin-app';
import { loadConfig } from '../src/config';
import { openConfigDb } from '../src/db';
import { buildSyncApp } from '../src/sync-app';

/** Both apps on one in-memory config DB; use app.inject() on them. */
export async function makeApps(env: Record<string, string> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-link-test-'));
  const config = loadConfig({ CONFIG_DB_PATH: ':memory:', DATA_DIR: dataDir, LOG_LEVEL: 'silent', ...env });
  const db = openConfigDb(config.configDbPath);
  const admin = await buildAdminApp(config, db);
  const sync = await buildSyncApp(config, db);
  const close = async () => {
    await Promise.all([admin.close(), sync.close()]);
    db.$client.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return { admin, sync, db, config, close };
}
