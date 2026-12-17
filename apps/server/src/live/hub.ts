import type { FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { eq, inArray } from 'drizzle-orm';
import { sendsToClient } from '@sync-link/core';
import type { ChangeSummary, TableRef } from '@sync-link/dialects';
import {
  LIVE_CLOSE,
  liveClientMessageSchema,
  PROTOCOL_VERSION,
  type LiveServerMessage,
  type LiveSyncReason,
} from '@sync-link/protocol';
import type { Db } from '../db';
import { syncUsers } from '../db/schema';
import { HttpError } from '../lib/errors';
import { hashToken } from '../lib/tokens';
import { childLogger, type Logger } from '../logger';
import { deviceByTokenHash, type AuthenticatedDevice } from '../services/devices';
import { latestVersion } from '../services/profiles';
import { rowState, syncContext } from '../services/sync';
import type { TargetDb } from '../target/target-db';

/**
 * Live notifications (docs/protocol.md, "Live notifications"): devices keep a WebSocket open on
 * the sync port and are told when to sync. Only a hint: the data always comes by handshake, push
 * and pull, so a lost message costs nothing but time (clients also sync on every `hello`).
 *
 * While connections exist, a poller asks the target database what changed since the last look
 * (one cheap query per tracked table) and tells each device whose pulled tables were changed by
 * someone else. Less often it compares the rows devices hold with filters that depend on other
 * tables or the time, which no recorded change tells of. Admin changes (profiles, users, devices,
 * tracking) come from the admin routes.
 */

export interface LiveOptions {
  /** How often the database is asked for changes while devices are connected. */
  pollMs: number;
  /** How often the rows of connected devices are compared with filters that depend on more than the row. */
  checkMs: number;
  /** How long a connection without Authorization header may take to send `auth`. */
  authTimeoutMs?: number;
  /** WebSocket ping interval; a connection that did not answer the last ping is dropped. */
  heartbeatMs?: number;
}

interface Connection {
  socket: WebSocket;
  /** Set once signed in. */
  device?: { id: string; userId: string; tokenHash: string };
  /** Table → state of the rows the device holds, as its last sync found them (filters that depend on more than the row). */
  rows: Map<string, string>;
  /** Answered the last ping (or sent something since). */
  alive: boolean;
  authTimer?: NodeJS.Timeout;
}

interface Baseline {
  version: number | null;
  installationId: string | null;
}

const sameName = (a: string | null, b: string | null) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase();

export class LiveHub {
  private readonly log: Logger;
  private readonly authTimeoutMs: number;
  private readonly heartbeatMs: number;
  /** Every open socket, signed in or not. */
  private readonly connections = new Set<Connection>();
  /** Signed-in connections by device id (devices.id): one per device. */
  private readonly byDevice = new Map<string, Connection>();
  private heartbeat: NodeJS.Timeout | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private checkTimer: NodeJS.Timeout | undefined;
  /** What the database looked like at the last poll; undefined: not known (not started, or the last poll failed). */
  private baseline: Baseline | undefined;
  private starting: Promise<void> | undefined;
  /** Bumped when the poller stops, so a poll still running does not schedule the next one. */
  private generation = 0;
  private pollFailing = false;
  private closed = false;

  constructor(
    private readonly db: Db,
    private readonly target: TargetDb,
    log: Logger,
    private readonly options: LiveOptions,
  ) {
    this.log = childLogger(log, 'live');
    this.authTimeoutMs = options.authTimeoutMs ?? 10_000;
    this.heartbeatMs = options.heartbeatMs ?? 30_000;
  }

  /** Number of signed-in connections. */
  get size() {
    return this.byDevice.size;
  }

  /** Ids (devices.id) of the devices connected now. */
  onlineDevices(): ReadonlySet<string> {
    return new Set(this.byDevice.keys());
  }

  /** Takes a new WebSocket (GET /sync/v1/live). Listeners are attached right away, so no message is lost. */
  accept(socket: WebSocket, req: FastifyRequest) {
    if (this.closed) {
      socket.close(1001, 'shutting_down');
      return;
    }
    const conn: Connection = { socket, rows: new Map(), alive: true };
    this.connections.add(conn);
    this.ensureHeartbeat();
    socket.on('pong', () => {
      conn.alive = true;
    });
    socket.on('message', (data, isBinary) => this.onMessage(conn, data.toString(), isBinary));
    socket.on('close', () => this.forget(conn));
    socket.on('error', (err) => this.log.debug({ err }, 'live connection error'));

    const header = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
    if (header) {
      this.signIn(conn, header[1]!);
    } else {
      conn.authTimer = setTimeout(() => this.drop(conn, LIVE_CLOSE.authTimeout, 'auth_timeout'), this.authTimeoutMs);
    }
  }

  private onMessage(conn: Connection, text: string, isBinary: boolean) {
    conn.alive = true;
    let message;
    try {
      if (isBinary) throw new Error('binary');
      message = liveClientMessageSchema.parse(JSON.parse(text));
    } catch {
      this.drop(conn, LIVE_CLOSE.badMessage, 'bad_message');
      return;
    }
    if (message.type === 'ping') {
      this.send(conn, { type: 'pong' });
    } else if (message.type === 'auth') {
      if (conn.device || !conn.authTimer) return this.drop(conn, LIVE_CLOSE.badMessage, 'already_signed_in');
      clearTimeout(conn.authTimer);
      conn.authTimer = undefined;
      this.signIn(conn, message.token);
    }
  }

  private signIn(conn: Connection, token: string) {
    const tokenHash = hashToken(token);
    let auth: AuthenticatedDevice;
    try {
      auth = deviceByTokenHash(this.db, tokenHash);
    } catch (err) {
      this.refuse(conn, err);
      return;
    }
    conn.device = { id: auth.device.id, userId: auth.user.id, tokenHash };
    const previous = this.byDevice.get(auth.device.id);
    this.byDevice.set(auth.device.id, conn);
    if (previous) this.drop(previous, LIVE_CLOSE.replaced, 'replaced');
    void this.startPoller().then(() => {
      // The baseline is set before `hello`: whatever changes from now on is announced, and the
      // device syncs on `hello` for everything before.
      if (this.byDevice.get(auth.device.id) === conn) {
        this.send(conn, { type: 'hello', serverTime: new Date().toISOString(), protocolVersion: PROTOCOL_VERSION });
      }
    });
  }

  private refuse(conn: Connection, err: unknown) {
    if (err instanceof HttpError && err.statusCode === 403) this.drop(conn, LIVE_CLOSE.forbidden, err.code);
    else if (err instanceof HttpError && err.statusCode === 401) this.drop(conn, LIVE_CLOSE.invalidToken, err.code);
    else {
      this.log.error({ err }, 'live sign-in failed');
      this.drop(conn, 1011, 'internal');
    }
  }

  private send(conn: Connection, message: LiveServerMessage) {
    if (conn.socket.readyState === conn.socket.OPEN) conn.socket.send(JSON.stringify(message));
  }

  private drop(conn: Connection, code: number, reason: string) {
    this.forget(conn);
    if (conn.socket.readyState === conn.socket.OPEN || conn.socket.readyState === conn.socket.CONNECTING) conn.socket.close(code, reason);
  }

  private forget(conn: Connection) {
    if (conn.authTimer) clearTimeout(conn.authTimer);
    conn.authTimer = undefined;
    this.connections.delete(conn);
    if (conn.device && this.byDevice.get(conn.device.id) === conn) this.byDevice.delete(conn.device.id);
    if (this.byDevice.size === 0) this.stopPoller();
    if (this.connections.size === 0 && this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
  }

  private ensureHeartbeat() {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
      for (const conn of [...this.connections]) {
        if (!conn.alive) {
          this.forget(conn);
          conn.socket.terminate();
          continue;
        }
        conn.alive = false;
        conn.socket.ping();
      }
      // A safety net for changes to devices and users the admin routes did not announce.
      this.recheck();
    }, this.heartbeatMs);
    this.heartbeat.unref();
  }

  // ---- what admin changes call ------------------------------------------------------------

  /**
   * Checks every connection's token again (after a device was blocked, revoked or signed in
   * anew, or a user disabled or deleted) and closes those that may no longer sync.
   */
  recheck() {
    for (const conn of [...this.byDevice.values()]) {
      try {
        deviceByTokenHash(this.db, conn.device!.tokenHash);
      } catch (err) {
        this.refuse(conn, err);
      }
    }
  }

  /** Tells these users' devices to sync. */
  notifyUsers(userIds: string[], reason: LiveSyncReason = 'profile') {
    const ids = new Set(userIds);
    for (const conn of this.byDevice.values()) if (ids.has(conn.device!.userId)) this.send(conn, { type: 'sync', reason });
  }

  /** Tells the devices of the users of a profile to sync (a new version). */
  notifyProfile(profileId: string) {
    if (this.byDevice.size === 0) return;
    const users = this.db.select({ id: syncUsers.id }).from(syncUsers).where(eq(syncUsers.profileId, profileId)).all();
    this.notifyUsers(users.map((u) => u.id));
  }

  /** Tells every connected device to sync. */
  notifyAll(reason: LiveSyncReason = 'profile') {
    for (const conn of this.byDevice.values()) this.send(conn, { type: 'sync', reason });
  }

  /** Closes every connection (server shutdown). */
  close() {
    this.closed = true;
    for (const conn of [...this.connections]) this.drop(conn, 1001, 'shutting_down');
    this.stopPoller();
  }

  // ---- the change poller ------------------------------------------------------------------

  /** Starts the poller if it is not running; resolves once it has its baseline. */
  private async startPoller() {
    // A start that was overtaken by a stop (every device left meanwhile) is started again.
    while (!this.pollTimer && !this.closed && this.byDevice.size > 0) {
      this.starting ??= (async () => {
        const generation = this.generation;
        const summary = await this.look(Number.MAX_SAFE_INTEGER);
        if (generation !== this.generation) return;
        this.baseline = summary && { version: summary.version, installationId: summary.installationId };
        this.schedule(generation);
        this.scheduleCheck(generation);
      })().finally(() => {
        this.starting = undefined;
      });
      await this.starting;
    }
  }

  private stopPoller() {
    this.generation++;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = undefined;
    this.baseline = undefined;
  }

  private schedule(generation: number) {
    this.pollTimer = setTimeout(() => {
      void this.poll().finally(() => {
        if (generation === this.generation && !this.closed) this.schedule(generation);
      });
    }, this.options.pollMs);
    this.pollTimer.unref();
  }

  private scheduleCheck(generation: number) {
    this.checkTimer = setTimeout(() => {
      void this.checkRows().finally(() => {
        if (generation === this.generation && !this.closed) this.scheduleCheck(generation);
      });
    }, this.options.checkMs);
    this.checkTimer.unref();
  }

  /** A device's sync found which rows it holds of a table (or brought it there). */
  noteRows(deviceId: string, table: string, state: string) {
    this.byDevice.get(deviceId)?.rows.set(table, state);
  }

  /**
   * Compares the rows connected devices hold with their filters, where these depend on other tables
   * or the time: no recorded change tells of those. Never throws.
   */
  private async checkRows() {
    /** By table hash (filter, values, ...): users with the same rows are asked for once. */
    const states = new Map<string, string>();
    for (const conn of [...this.byDevice.values()]) {
      if (conn.rows.size === 0) continue;
      try {
        const { pulled } = await syncContext(this.db, this.target, deviceByTokenHash(this.db, conn.device!.tokenHash));
        let hit = false;
        for (const p of pulled) {
          const held = conn.rows.get(p.table.name);
          if (held === undefined || !p.verify) continue;
          const state = states.get(p.hash) ?? (await rowState(this.target, p));
          states.set(p.hash, state);
          // Not when the device synchronized meanwhile. Told once: the sync notes the new state.
          if (state === held || conn.rows.get(p.table.name) !== held) continue;
          conn.rows.set(p.table.name, state);
          hit = true;
        }
        if (hit) this.send(conn, { type: 'sync', reason: 'changes' });
      } catch (err) {
        // A device signed out or blocked is dropped elsewhere; a database that fails is asked again next time.
        this.log.debug({ err }, 'cannot check the rows of a connected device');
      }
    }
  }

  /** What changed after `after`; undefined when the database cannot say (logged once). */
  private async look(after: number): Promise<ChangeSummary | undefined> {
    try {
      const summary = await this.target.run((d) => d.changedSince(after));
      if (this.pollFailing) this.log.info('looking for changes works again');
      this.pollFailing = false;
      return summary;
    } catch (err) {
      if (!this.pollFailing) this.log.warn({ err: (err as Error).message }, 'cannot look for changes in the target database');
      this.pollFailing = true;
      return undefined;
    }
  }

  /** One look at the database; never throws. */
  private async poll() {
    if (this.byDevice.size === 0) return;
    const generation = this.generation;
    const before = this.baseline;
    const now = await this.look(before?.version ?? 0);
    // Stopped meanwhile: the next start takes a baseline of its own.
    if (generation !== this.generation) return;
    if (!now) {
      this.baseline = undefined;
      return;
    }
    this.baseline = { version: now.version, installationId: now.installationId };
    if (!before) {
      // Nothing is known about the time in between (the database was not usable): everyone syncs.
      this.notifyAll('changes');
    } else if (now.installationId !== before.installationId || (now.version ?? -1) < (before.version ?? -1)) {
      // Tracking was installed anew or removed: the devices' tables are loaded again.
      this.notifyAll('profile');
    } else if (now.tables.length > 0) {
      try {
        this.notifyChanges(now.tables);
      } catch (err) {
        this.log.error({ err }, 'live notification failed');
      }
    }
  }

  /** Tells each device whose pulled tables were changed by someone else. */
  private notifyChanges(changed: ChangeSummary['tables']) {
    const conns = [...this.byDevice.values()];
    const users = new Map(
      this.db
        .select({ id: syncUsers.id, profileId: syncUsers.profileId })
        .from(syncUsers)
        .where(inArray(syncUsers.id, [...new Set(conns.map((c) => c.device!.userId))]))
        .all()
        .map((u) => [u.id, u.profileId]),
    );
    const pulledByProfile = new Map<string, TableRef[]>();
    const pulled = (profileId: string) => {
      let tables = pulledByProfile.get(profileId);
      if (!tables) {
        const version = latestVersion(this.db, profileId);
        tables = (version?.schema.tables ?? []).filter((t) => sendsToClient(t.direction)).map((t) => t.source);
        pulledByProfile.set(profileId, tables);
      }
      return tables;
    };
    for (const conn of conns) {
      const profileId = users.get(conn.device!.userId);
      if (!profileId) continue;
      const tables = pulled(profileId);
      const hit = changed.some(
        (c) =>
          c.origins.some((o) => o !== conn.device!.id) &&
          tables.some((t) => sameName(t.schema, c.table.schema) && sameName(t.name, c.table.name)),
      );
      if (hit) this.send(conn, { type: 'sync', reason: 'changes' });
    }
  }
}
