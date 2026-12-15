import path from 'node:path';

/** All settings come from environment variables; .env.example and docs/configuration.md list them. */
export interface AppConfig {
  host: string;
  /** Port of the admin web UI and its API (ADMIN_PORT). */
  adminPort: number;
  /** Port the devices sync on (SYNC_PORT). */
  syncPort: number;
  /** Directory holding config.db, the server's own database. */
  dataDir: string;
  /** SQLite file of the server's own configuration, or ':memory:' (tests). Defaults to <dataDir>/config.db. */
  configDbPath: string;
  /** true behind a reverse proxy, so client IPs are correct. */
  trustProxy: boolean;
  /** Built admin SPA to serve; undefined = API only (dev uses the Vite dev server). */
  webDist: string | undefined;
  logLevel: string;
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function port(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`${name} must be a port number (0-65535), got "${raw}"`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const dataDir = path.resolve(env.DATA_DIR ?? './data');
  const adminPort = port(env, 'ADMIN_PORT', 3000);
  const syncPort = port(env, 'SYNC_PORT', 3001);
  // Port 0 (any free port) is used by tests for both.
  if (adminPort !== 0 && adminPort === syncPort) throw new Error('ADMIN_PORT and SYNC_PORT must differ');
  return {
    host: env.HOST ?? '0.0.0.0',
    adminPort,
    syncPort,
    dataDir,
    configDbPath: env.CONFIG_DB_PATH ?? path.join(dataDir, 'config.db'),
    trustProxy: bool(env.TRUST_PROXY, false),
    webDist: env.WEB_DIST,
    logLevel: env.LOG_LEVEL ?? 'info',
  };
}
