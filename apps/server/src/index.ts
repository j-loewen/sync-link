import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAdminApp } from './admin-app';
import { runCli } from './cli';
import { loadConfig } from './config';
import { checkDataDir } from './data-dir';
import { openConfigDb } from './db';
import { LiveHub } from './live/hub';
import { Maintenance } from './services/maintenance';
import { UserSource } from './services/user-source';
import { buildSyncApp } from './sync-app';
import { TargetDb } from './target/target-db';
import { createLogger } from './logger';

const config = loadConfig();
if (await runCli(process.argv.slice(2), config)) process.exit();

// In the production bundle the SPA build is copied to dist/public next to this file.
const bundledWeb = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
config.webDist ??= fs.existsSync(bundledWeb) ? bundledWeb : undefined;

try {
  checkDataDir(config.configDbPath);
} catch (err) {
  // A plain message, not a stack trace: this is a setup problem, not a bug.
  console.error(`sync-link cannot start:\n${(err as Error).message}`);
  process.exit(1);
}
const db = openConfigDb(config.configDbPath);
const log = createLogger(config);
const target = new TargetDb(config.targetDb, log);
const live = new LiveHub(db, target, log, { pollMs: config.livePollMs, checkMs: config.liveCheckMs });
const userSource = new UserSource(db, target, live, log);
const maintenance = new Maintenance(db, target, config, log);
const services = { live, userSource, maintenance };
const admin = await buildAdminApp(config, db, target, log, services);
const sync = await buildSyncApp(config, db, target, log, services);

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  admin.log.info(`${signal} received, shutting down`);
  userSource.stop();
  maintenance.stop();
  await Promise.allSettled([sync.close(), admin.close()]);
  await target.close();
  db.$client.close();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await admin.listen({ host: config.host, port: config.adminPort });
await sync.listen({ host: config.host, port: config.syncPort });
admin.log.info(`Data in ${config.dataDir}`);
// Connects to the target database, and keeps retrying while it is not usable.
await target.start();
// Imports the users of the user source (if one is set up), then keeps them fresh.
userSource.start();
maintenance.start();
if (!config.webDist) admin.log.info('No web build found: the admin port serves the API only (use the Vite dev server)');
