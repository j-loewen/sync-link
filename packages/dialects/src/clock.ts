import type { TrackingInfo } from '@sync-link/protocol';
import type { WriteSession } from './types';

/**
 * The database server's clock, as seen from sync-link's. Triggers record when rows changed with the
 * database server's clock; LastWriteWins compares those times with device times on sync-link's clock
 * (corrected by the handshake). A database on another machine whose clock is off would tip the
 * decision, so adapters of database servers report change times on sync-link's clock.
 */
export class DbClock {
  /** Database time minus sync-link time, in milliseconds. */
  private offset = 0;
  private measuredAt = Number.NEGATIVE_INFINITY;

  constructor(
    /** The database server's current time (ms since 1970, UTC). */
    private readonly now: () => Promise<number>,
    private readonly everyMs = 5 * 60_000,
  ) {}

  /** Measures the offset (the best of three round trips); an offset within the measurement's uncertainty counts as none. */
  async measure(): Promise<void> {
    let best: { offset: number; rtt: number } | null = null;
    for (let i = 0; i < 3; i++) {
      const before = Date.now();
      const db = await this.now();
      const after = Date.now();
      const sample = { offset: db - (before + after) / 2, rtt: after - before };
      if (!best || sample.rtt < best.rtt) best = sample;
    }
    this.offset = best && Math.abs(best.offset) > best.rtt + 1 ? Math.round(best.offset) : 0;
    this.measuredAt = Date.now();
  }

  /** Measures again when the last measurement is old; a failure keeps the last offset. */
  async refresh(): Promise<void> {
    if (Date.now() - this.measuredAt < this.everyMs) return;
    await this.measure().catch(() => undefined);
  }

  /** A time the database recorded (ISO, UTC), on sync-link's clock. */
  toLocal(iso: string | null): string | null {
    if (iso === null || this.offset === 0) return iso;
    const t = Date.parse(iso);
    return Number.isNaN(t) ? iso : new Date(t - this.offset).toISOString();
  }

  /** The session, with the change times it reads on sync-link's clock. */
  session(s: WriteSession): WriteSession {
    const readRow: WriteSession['readRow'] = async (...args) => {
      const row = await s.readRow(...args);
      return row && { ...row, changedAt: this.toLocal(row.changedAt) };
    };
    return Object.assign(Object.create(s) as WriteSession, { readRow });
  }

  /** The status, with its last change times on sync-link's clock. */
  status(info: TrackingInfo): TrackingInfo {
    return { ...info, tables: info.tables.map((t) => ({ ...t, lastChangeAt: this.toLocal(t.lastChangeAt) })) };
  }
}
