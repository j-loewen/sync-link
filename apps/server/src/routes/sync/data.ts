import type { FastifyInstance, FastifyRequest } from 'fastify';
import { handshakeSchema, pullSchema, pushSchema, snapshotSchema, type HandshakeResult, type PullResult, type PushResult, type SnapshotResult, type SyncLogDetails } from '@sync-link/protocol';
import type { Db } from '../../db';
import { parse } from '../../lib/errors';
import { requireDevice } from '../../plugins/device-auth';
import { push } from '../../services/push';
import { handshake, pull, snapshot } from '../../services/sync';
import type { TargetDb } from '../../target/target-db';

/** Numbers for the sync log; `skip`: nothing worth an entry. */
function note(req: FastifyRequest, details: SyncLogDetails, skip = false) {
  if (!req.syncLog) return;
  req.syncLog.details = details;
  req.syncLog.skip = skip;
}

/** Handshake, push, snapshots of the tables the handshake names, pulls (docs/protocol.md). */
export async function syncDataRoutes(app: FastifyInstance, { db, target }: { db: Db; target: TargetDb }) {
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

  app.post('/sync/v1/push', async (req): Promise<PushResult> => {
    const auth = requireDevice(db, req);
    const result = await push(db, target, auth, parse(pushSchema, req.body));
    const count = (status: string) => result.results.filter((r) => r.status === status).length;
    note(req, { applied: count('applied'), conflicts: count('conflict'), rejected: count('rejected'), replayed: result.replayed });
    return result;
  });
}
