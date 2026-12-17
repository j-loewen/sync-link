import type { FastifyInstance, FastifyRequest } from 'fastify';
import { and, desc, eq, gt, inArray, lt, lte, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type { SyncLogDetails, SyncLogEntryDto, SyncLogKind, SyncLogPage, syncLogQuerySchema } from '@sync-link/protocol';
import type { Db } from '../db';
import { syncLog, type SyncLogRow } from '../db/schema';
import { HttpError } from '../lib/errors';
import type { AuthenticatedDevice } from './devices';

/**
 * The sync log (docs/administration.md, "Sync log"): every request of the device protocol that is
 * worth keeping becomes one entry: sign-ins, handshakes, pushes, pulls that sent changes,
 * finished snapshots, and every failed request. Handlers add the device and numbers to
 * `req.syncLog`; the sync app's hooks write the entry when the answer is sent.
 */

export interface SyncLogNote {
  device?: AuthenticatedDevice;
  /** What was typed at a sign-in. */
  username?: string;
  details?: SyncLogDetails;
  /** Nothing worth keeping (a pull without changes, a snapshot page before the last). Errors are kept anyway. */
  skip?: boolean;
  error?: { code: string; message: string };
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set on the sync app's requests (null elsewhere). */
    syncLog: SyncLogNote | null;
  }
}

const KINDS: Record<string, SyncLogKind> = {
  '/sync/v1/login': 'sign_in',
  '/sync/v1/logout': 'sign_out',
  '/sync/v1/handshake': 'handshake',
  '/sync/v1/snapshot': 'snapshot',
  '/sync/v1/pull': 'pull',
  '/sync/v1/push': 'push',
};
/** Not logged: health checks, the live socket (its own life), "who am I". */
const IGNORED = new Set(['/sync/health', '/sync/v1/live', '/sync/v1/me']);

const MAX_MESSAGE = 1000;
/** Answers that are part of the protocol, not failures: logged with their code, counted as ok. */
const EXPECTED = new Set(['handshake_required']);

/** Hooks of the sync app that write the log. */
export function installSyncLog(app: FastifyInstance, db: Db) {
  app.decorateRequest('syncLog', null);
  app.addHook('onRequest', async (req) => {
    req.syncLog = {};
  });
  app.addHook('onError', async (req, _reply, err) => {
    if (!req.syncLog) return;
    if (err instanceof HttpError) req.syncLog.error = { code: err.code, message: err.message };
    else req.syncLog.error = { code: (err as { code?: string }).code ?? 'internal', message: err.message };
  });
  app.addHook('onResponse', async (req, reply) => {
    const note = req.syncLog;
    const url = req.routeOptions.url;
    if (!note || !url || IGNORED.has(url)) return;
    const ok = reply.statusCode < 400 || EXPECTED.has(note.error?.code ?? '');
    if (ok && note.skip) return;
    try {
      writeEntry(db, req, {
        kind: KINDS[url] ?? 'other',
        ok,
        status: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
        note,
      });
    } catch (err) {
      // The log must never break syncing.
      req.log.error({ err }, 'cannot write the sync log');
    }
  });
}

function writeEntry(db: Db, req: FastifyRequest, e: { kind: SyncLogKind; ok: boolean; status: number; durationMs: number; note: SyncLogNote }) {
  const { device, user } = e.note.device ?? {};
  db.insert(syncLog)
    .values({
      kind: e.kind,
      ok: e.ok,
      status: e.status,
      code: e.note.error?.code ?? (e.status >= 400 ? 'error' : null),
      message: e.note.error?.message.slice(0, MAX_MESSAGE) ?? null,
      deviceId: device?.id ?? null,
      deviceName: device?.name ?? '',
      userId: user?.id ?? null,
      username: (user?.username ?? e.note.username ?? '').slice(0, 100),
      ip: req.ip,
      durationMs: e.durationMs,
      details: e.note.details ?? null,
    })
    .run();
}

const toDto = (r: SyncLogRow): SyncLogEntryDto => ({
  id: r.id,
  at: r.at.toISOString(),
  kind: r.kind,
  ok: r.ok,
  status: r.status,
  code: r.code,
  message: r.message,
  deviceId: r.deviceId,
  deviceName: r.deviceName,
  userId: r.userId,
  username: r.username,
  ip: r.ip,
  durationMs: r.durationMs,
  details: r.details,
});

export function listSyncLog(db: Db, q: z.output<typeof syncLogQuerySchema>): SyncLogPage {
  const where: SQL[] = [];
  if (q.deviceId) where.push(eq(syncLog.deviceId, q.deviceId));
  if (q.userId) where.push(eq(syncLog.userId, q.userId));
  if (q.errors !== undefined) where.push(eq(syncLog.ok, !q.errors));
  if (q.kind) where.push(eq(syncLog.kind, q.kind));
  if (q.before) where.push(lt(syncLog.id, q.before));
  const rows = db
    .select()
    .from(syncLog)
    .where(and(...where))
    .orderBy(desc(syncLog.id))
    .limit(q.limit + 1)
    .all();
  const more = rows.length > q.limit;
  const entries = rows.slice(0, q.limit).map(toDto);
  return { entries, next: more ? entries[entries.length - 1]!.id : null };
}

/** Each device's latest entry, if it failed: the device list shows it. */
export function lastErrors(db: Db, deviceIds: string[]): Map<string, SyncLogEntryDto> {
  if (deviceIds.length === 0) return new Map();
  const latest = db
    .select({ id: sql<number>`max(${syncLog.id})` })
    .from(syncLog)
    .where(inArray(syncLog.deviceId, deviceIds))
    .groupBy(syncLog.deviceId);
  const rows = db
    .select()
    .from(syncLog)
    .where(and(inArray(syncLog.id, latest), eq(syncLog.ok, false)))
    .all();
  return new Map(rows.map((r) => [r.deviceId!, toDto(r)]));
}

/** Removes entries older than `days`; returns how many. */
export function pruneSyncLog(db: Db, days: number, now = Date.now()): number {
  return db
    .delete(syncLog)
    .where(lte(syncLog.at, new Date(now - days * 86_400_000)))
    .run().changes;
}

/** Counts for the dashboard: the last 24 hours. */
export function lastDay(db: Db, now = Date.now()) {
  const since = gt(syncLog.at, new Date(now - 86_400_000));
  const row = db
    .select({
      syncs: sql<number>`coalesce(sum(${syncLog.kind} = 'handshake' and ${syncLog.ok}), 0)`,
      pushes: sql<number>`coalesce(sum(${syncLog.kind} = 'push' and ${syncLog.ok}), 0)`,
      changesPulled: sql<number>`coalesce(sum(case when ${syncLog.kind} = 'pull' and ${syncLog.ok} then json_extract(${syncLog.details}, '$.changes') end), 0)`,
      // Every failed request, failed sign-ins included; deviceErrors: those of signed-in devices.
      errors: sql<number>`coalesce(sum(not ${syncLog.ok}), 0)`,
      deviceErrors: sql<number>`coalesce(sum(not ${syncLog.ok} and ${syncLog.kind} <> 'sign_in'), 0)`,
      failedSignIns: sql<number>`coalesce(sum(not ${syncLog.ok} and ${syncLog.kind} = 'sign_in'), 0)`,
      errorDevices: sql<number>`count(distinct case when not ${syncLog.ok} and ${syncLog.kind} <> 'sign_in' then ${syncLog.deviceId} end)`,
    })
    .from(syncLog)
    .where(since)
    .get()!;
  return row;
}
