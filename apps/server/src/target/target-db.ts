import { createDialect, DialectError, type Dialect } from '@sync-link/dialects';
import type { DatabaseStatus } from '@sync-link/protocol';
import type { TargetDbConfig } from '../config';
import { HttpError } from '../lib/errors';
import { childLogger, type Logger } from '../logger';

/** Retry interval while the target database is not usable (it may come up after sync-link). */
const RETRY_MS = 30_000;

/**
 * The connection to the target database. The server runs without it (not configured, or down)
 * and reports why; `check()` and a timer reconnect.
 */
export class TargetDb {
  private readonly dialect: Dialect | undefined;
  private current: DatabaseStatus;
  private retry: NodeJS.Timeout | undefined;
  private readonly log: Logger;

  constructor(config: TargetDbConfig | undefined, log: Logger) {
    this.log = childLogger(log, 'database');
    const base = { error: null, serverVersion: null, checkedAt: null };
    if (!config) {
      this.current = { state: 'not_configured', type: null, target: null, ...base };
    } else if ('invalid' in config) {
      this.current = { state: 'error', type: null, target: null, ...base, error: config.invalid };
    } else {
      this.dialect = createDialect(config);
      this.current = { state: 'error', type: this.dialect.type, target: this.dialect.target, ...base, error: 'Not checked yet' };
    }
  }

  status(): DatabaseStatus {
    return this.current;
  }

  /** Connects (if needed) and pings; the result is the new status. Never throws. */
  async check(): Promise<DatabaseStatus> {
    if (!this.dialect) return this.current;
    const before = this.current.state;
    try {
      await this.dialect.connect();
      const { version } = await this.dialect.ping();
      this.current = { ...this.current, state: 'connected', error: null, serverVersion: version, checkedAt: new Date().toISOString() };
      if (before !== 'connected') this.log.info({ target: this.dialect.target, version }, 'target database connected');
    } catch (err) {
      const message = err instanceof DialectError ? err.message : `Unexpected error: ${(err as Error).message}`;
      if (!(err instanceof DialectError)) this.log.error({ err }, 'target database check failed');
      else if (before === 'connected' || this.current.error !== message) this.log.warn({ target: this.dialect.target, code: err.code }, message);
      this.current = { ...this.current, state: 'error', error: message, checkedAt: new Date().toISOString() };
    }
    return this.current;
  }

  /** Checks now, then keeps retrying while the database is not usable. */
  async start(): Promise<void> {
    await this.check();
    if (!this.dialect) return;
    this.retry = setInterval(() => {
      if (this.current.state !== 'connected') void this.check();
    }, RETRY_MS);
    this.retry.unref();
  }

  /** The adapter, connected; throws 503 with the reason when the database is not usable. */
  async use(): Promise<Dialect> {
    if (this.current.state !== 'connected') await this.check();
    if (!this.dialect || this.current.state !== 'connected') {
      throw new HttpError(503, this.dialect ? 'db_unavailable' : 'db_not_configured', this.current.error ?? 'No database is configured (DB_TYPE).');
    }
    return this.dialect;
  }

  async close(): Promise<void> {
    clearInterval(this.retry);
    await this.dialect?.close();
  }
}
