import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  checkRowsSchema,
  handshakeSchema,
  keysSchema,
  pullSchema,
  pushSchema,
  snapshotSchema,
  type CheckRowsResult,
  type HandshakeResult,
  type KeysResult,
  type PullResult,
  type PushResult,
  type SnapshotResult,
  type SyncLogDetails,
} from '@sync-link/protocol';
import type { Db } from '../../db';
import { parse } from '../../lib/errors';
import type { LiveHub } from '../../live/hub';
import { requireDevice } from '../../plugins/device-auth';
import { push } from '../../services/push';
import { checkRows, handshake, keys, pull, snapshot } from '../../services/sync';
import type { TargetDb } from '../../target/target-db';

/** Numbers for the sync log; `skip`: nothing worth an entry. */
function note(req: FastifyRequest, details: SyncLogDetails, skip = false) {
  if (!req.syncLog) return;
  req.syncLog.details = details;
  req.syncLog.skip = skip;
}

/** Handshake, push, snapshots of the tables the handshake names, pulls, checking rows (docs/protocol.md). */
export async function syncDataRoutes(app: FastifyInstance, { db, target, live }: { db: Db; target: TargetDb; live: LiveHub }) {
  app.post('/sync/v1/handshake', async (req): Promise<HandshakeResult> => {
    const auth = requireDevice(db, req);
    const result = await handshake(db, target, auth, parse(handshakeSchema, req.body));
    note(req, { ...(result.profile && { profileVersion: result.profile.version }), resnapshot: result.resnapshot, reset: result.reset });
    return result;
  });

  app.post('/sync/v1/snapshot', async (req): Promise<SnapshotResult> => {
    const auth = requireDevice(db, req);
    const input = parse(snapshotSchema, req.body);
    const result = await snapshot(db, target, auth, input);
    // One entry per table, when its last page was sent.
    note(req, { table: input.table }, result.next !== null);
    return result;
  });

  app.post('/sync/v1/pull', async (req): Promise<PullResult> => {
    const auth = requireDevice(db, req);
    const result = await pull(db, target, auth, parse(pullSchema, req.body));
    note(req, { changes: result.changes.length }, result.changes.length === 0);
    return result;
  });

  /** The device compares its rows with the filter's (tables the handshake lists in `verify`). Logged only when it fails. */
  app.post('/sync/v1/check', async (req): Promise<CheckRowsResult> => {
    const auth = requireDevice(db, req);
    note(req, {}, true);
    return checkRows(db, target, auth, parse(checkRowsSchema, req.body), (table, state) => live.noteRows(auth.device.id, table, state));
  });

  app.post('/sync/v1/keys', async (req): Promise<KeysResult> => {
    const auth = requireDevice(db, req);
    note(req, {}, true);
    return keys(db, target, auth, parse(keysSchema, req.body), (table, state) => live.noteRows(auth.device.id, table, state));
  });

  app.post('/sync/v1/push', async (req): Promise<PushResult> => {
    const auth = requireDevice(db, req);
    const result = await push(db, target, auth, parse(pushSchema, req.body));
    const count = (status: string) => result.results.filter((r) => r.status === status).length;
    note(req, { applied: count('applied'), conflicts: count('conflict'), rejected: count('rejected'), replayed: result.replayed });
    return result;
  });
}
