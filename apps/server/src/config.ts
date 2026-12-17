import path from 'node:path';
import { DB_TYPES } from '@sync-link/protocol';
import type { DialectSettings } from '@sync-link/dialects';

/**
 * The target database (DB_* variables). `invalid` holds a readable configuration error: the
 * server still starts, and the web UI shows the error, instead of a restart loop.
 */
export type TargetDbConfig = DialectSettings | { invalid: string };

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
  /** Admin sign-in lifetime in days (sliding). */
  sessionDays: number;
  /** Secure flag of the admin session cookie (COOKIE_SECURE); set it when the admin UI is served over https. */
  cookieSecure: boolean;
  /** Undefined when DB_TYPE is not set. */
  targetDb: TargetDbConfig | undefined;
  /** Built admin SPA to serve; undefined = API only (dev uses the Vite dev server). */
  webDist: string | undefined;
  logLevel: string;
  /**
   * How often the change counter is checked while devices are connected live, in ms
   * (LIVE_POLL_SECONDS: seconds, decimals allowed, 0.1–300).
   */
  livePollMs: number;
  /**
   * How often the rows of connected devices are compared with their filters where these depend on
   * other tables or the time, in ms (LIVE_CHECK_SECONDS, 10–86400).
   */
  liveCheckMs: number;
  /** Days the sync log keeps its entries (SYNC_LOG_DAYS, 1–3650). */
  syncLogDays: number;
  /**
   * Recorded deletes are pruned once every device that synchronized in this many days has pulled
   * them (TRACKING_KEEP_DAYS, 1–3650); devices away longer load their tables again.
   */
  trackingKeepDays: number;
  /**
   * Web origins that may call the sync API from a browser or WebView (SYNC_CORS_ORIGINS): '*' (any),
   * a list, or [] (none). Devices authenticate with a bearer token, never with cookies.
   */
  syncCorsOrigins: '*' | string[];
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function int(value: string | undefined, fallback: number): number {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}

function seconds(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback * 1000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} must be a number of seconds from ${min} to ${max}, got "${raw}"`);
  return Math.round(n * 1000);
}

function days(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 3650) throw new Error(`${name} must be a whole number of days from 1 to 3650, got "${raw}"`);
  return n;
}

function port(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`${name} must be a port number (0-65535), got "${raw}"`);
  return n;
}

function targetDb(env: NodeJS.ProcessEnv): TargetDbConfig | undefined {
  const type = env.DB_TYPE?.trim().toLowerCase();
  if (!type) return undefined;
  switch (type) {
    case 'sqlite': {
      const file = env.DB_FILE?.trim();
      if (!file) return { invalid: 'DB_TYPE is sqlite, but DB_FILE (the path of the database file) is not set.' };
      return { type, file: path.resolve(file) };
    }
    case 'postgres':
    case 'postgresql':
      return server(env, 'postgres');
    case 'mysql':
    case 'mariadb':
      return server(env, 'mysql', type);
    case 'mssql':
    case 'sqlserver':
      return server(env, 'mssql', type);
    case 'oracle':
      return server(env, 'oracle');
    default:
      return { invalid: `DB_TYPE "${type}" is not supported (yet). Supported: ${DB_TYPES.join(', ')}.` };
  }
}

/** A database server: PostgreSQL, MySQL/MariaDB (DB_TYPE mysql or mariadb: the same adapter), SQL Server or Oracle. */
function server(env: NodeJS.ProcessEnv, type: 'postgres' | 'mysql' | 'mssql' | 'oracle', name: string = type): TargetDbConfig {
  const url = env.DB_URL?.trim() || null;
  let host = env.DB_HOST?.trim() ?? '';
  // SQL Server: DB_HOST host\instance names an instance; its port comes from SQL Server Browser unless DB_PORT is set.
  let instance: string | null = null;
  if (type === 'mssql') {
    const at = host.indexOf('\\');
    if (at >= 0) {
      instance = host.slice(at + 1).trim() || null;
      host = host.slice(0, at).trim();
    }
  }
  if (!url && !host) return { invalid: `DB_TYPE is ${name}, but neither DB_HOST nor DB_URL is set.` };
  const database = env.DB_NAME?.trim() ?? '';
  if (!url && !database) return { invalid: `DB_TYPE is ${name}, but DB_NAME (${type === 'oracle' ? 'the service name' : 'the database'}) is not set.` };
  let dbPort: number;
  try {
    dbPort = port(env, 'DB_PORT', type === 'postgres' ? 5432 : type === 'mysql' ? 3306 : type === 'oracle' ? 1521 : 1433);
  } catch (err) {
    return { invalid: (err as Error).message };
  }
  const sslRaw = (env.DB_SSL?.trim().toLowerCase() || 'off').replace(/^(false|0|no|disable)$/, 'off').replace(/^(true|1|yes|require|verify-full)$/, 'on');
  if (sslRaw !== 'off' && sslRaw !== 'on' && sslRaw !== 'no-verify') return { invalid: `DB_SSL must be off, on or no-verify, got "${env.DB_SSL}".` };
  const common = { url, host, port: dbPort, database, password: env.DB_PASSWORD ?? '', ssl: sslRaw } as const;
  if (type === 'mssql') {
    const instancePort = instance && !env.DB_PORT?.trim() ? null : dbPort;
    return { type, ...common, port: instancePort, instance, user: env.DB_USER?.trim() || 'sa', metaSchema: env.DB_META_SCHEMA?.trim() || 'sync_link' };
  }
  if (type === 'mysql') {
    // Without DB_META_SCHEMA sync-link's tables go into the target database itself.
    return { type, ...common, user: env.DB_USER?.trim() || 'root', metaSchema: env.DB_META_SCHEMA?.trim() || null };
  }
  if (type === 'oracle') {
    // Oracle has no usual user to assume; without DB_META_SCHEMA sync-link's objects go into the user's own schema.
    const user = env.DB_USER?.trim() ?? '';
    if (!user && !/^oracle:\/\/[^@/]+@/i.test(url ?? '')) return { invalid: 'DB_TYPE is oracle, but DB_USER is not set.' };
    return { type, ...common, user, metaSchema: env.DB_META_SCHEMA?.trim() || null };
  }
  return { type, ...common, user: env.DB_USER?.trim() || 'postgres', metaSchema: env.DB_META_SCHEMA?.trim() || 'sync_link' };
}

/** '*' (the default), 'none', or origins separated by commas or spaces. */
function corsOrigins(value: string | undefined): '*' | string[] {
  const v = value?.trim() ?? '';
  if (v === '' || v === '*') return '*';
  if (v.toLowerCase() === 'none') return [];
  return v
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((origin) => {
      let url: URL;
      try {
        url = new URL(origin);
      } catch {
        throw new Error(`SYNC_CORS_ORIGINS: "${origin}" is not an origin (like https://localhost)`);
      }
      // Schemes without an origin of their own (app://localhost on iOS): as written, lowercase.
      return url.origin !== 'null' ? url.origin : origin.replace(/\/+$/, '').toLowerCase();
    });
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
    sessionDays: Math.max(1, int(env.SESSION_DAYS, 7)),
    cookieSecure: bool(env.COOKIE_SECURE, false),
    targetDb: targetDb(env),
    webDist: env.WEB_DIST,
    logLevel: env.LOG_LEVEL ?? 'info',
    livePollMs: seconds(env, 'LIVE_POLL_SECONDS', 2, 0.1, 300),
    liveCheckMs: seconds(env, 'LIVE_CHECK_SECONDS', 300, 10, 86_400),
    syncLogDays: days(env, 'SYNC_LOG_DAYS', 30),
    trackingKeepDays: days(env, 'TRACKING_KEEP_DAYS', 30),
    syncCorsOrigins: corsOrigins(env.SYNC_CORS_ORIGINS),
  };
}
