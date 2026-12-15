import { and, eq, gte, isNotNull } from 'drizzle-orm';
import type { PruneResult } from '@sync-link/protocol';
import type { AppConfig } from '../config';
import type { Db } from '../db';
import { devices, syncUsers } from '../db/schema';
import { childLogger, type Logger } from '../logger';
import type { TargetDb } from '../target/target-db';
import { getSetting, setSetting } from './settings';
import { pruneSyncLog } from './sync-log';

const PRUNE_KEY = 'last_prune';
const INTERVAL_MS = 60 * 60_000;

/**
 * Housekeeping, hourly: the sync log loses entries older than SYNC_LOG_DAYS, and the tracking
 * tables lose recorded deletes every device still syncing has pulled.
 *
 * Which deletes are kept: devices that synchronized a profile in the last TRACKING_KEEP_DAYS keep
 * everything after the oldest cursor among them (their cursors are recorded by handshake and
 * pull). A device away longer, or one whose cursor is older for any other reason, gets a full
 * reload on its next handshake (its cursor is below `prunedVersion`): never a pull that misses
 * a delete.
 */
export class Maintenance {
  private readonly log: Logger;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;

  constructor(
    private readonly db: Db,
    private readonly target: TargetDb,
    private readonly config: Pick<AppConfig, 'syncLogDays' | 'trackingKeepDays'>,
    log: Logger,
  ) {
    this.log = childLogger(log, 'maintenance');
  }

  lastPrune(): PruneResult | null {
    return getSetting<PruneResult>(this.db, PRUNE_KEY) ?? null;
  }

  /** Removes the recorded deletes no active device needs any more. Never throws. */
  async pruneTracking(now = Date.now()): Promise<PruneResult> {
    const at = new Date(now).toISOString();
    let result: PruneResult;
    try {
      if (this.target.status().state === 'not_configured') return { at, ok: true, error: null, upTo: null, removed: 0, oldestDevice: null };
      const info = await this.target.run((d) => d.trackingStatus());
      if (!info.installed || info.version === null) {
        result = { at, ok: true, error: null, upTo: null, removed: 0, oldestDevice: null };
      } else {
        const active = this.db
          .select({ id: devices.id, name: devices.name, username: syncUsers.username, cursor: devices.syncCursor })
          .from(devices)
          .innerJoin(syncUsers, eq(syncUsers.id, devices.userId))
          .where(and(eq(devices.blocked, false), isNotNull(devices.syncedProfileId), gte(devices.lastSyncAt, new Date(now - this.config.trackingKeepDays * 86_400_000))))
          .all()
          // Devices from before cursors were recorded count as having nothing yet.
          .map((d) => ({ ...d, cursor: d.cursor ?? 0 }))
          .sort((a, b) => a.cursor - b.cursor);
        const oldest = active[0];
        // Cursors of another installation (a replaced database) can be ahead of this one.
        const upTo = Math.min(oldest?.cursor ?? info.version, info.version);
        const removed = await this.target.run((d) => d.pruneDeleted(upTo));
        result = { at, ok: true, error: null, upTo, removed, oldestDevice: oldest ?? null };
        if (removed > 0) this.log.info({ upTo, removed }, 'recorded deletes pruned');
      }
    } catch (err) {
      result = { at, ok: false, error: (err as Error).message, upTo: null, removed: 0, oldestDevice: null };
      this.log.warn({ err: (err as Error).message }, 'pruning recorded deletes failed');
    }
    setSetting(this.db, PRUNE_KEY, result);
    return result;
  }

  /** Both jobs, one run at a time. */
  run(): Promise<void> {
    this.running ??= (async () => {
      try {
        const removed = pruneSyncLog(this.db, this.config.syncLogDays);
        if (removed > 0) this.log.info({ removed }, 'old sync log entries removed');
      } catch (err) {
        this.log.error({ err }, 'pruning the sync log failed');
      }
      await this.pruneTracking();
    })().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  start() {
    void this.run();
    this.timer = setInterval(() => void this.run(), INTERVAL_MS);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
