import type { FastifyInstance } from 'fastify';
import { handshakeSchema, pullSchema, pushSchema, snapshotSchema, type HandshakeResult, type PullResult, type PushResult, type SnapshotResult } from '@sync-link/protocol';
import type { Db } from '../../db';
import { parse } from '../../lib/errors';
import { requireDevice } from '../../plugins/device-auth';
import { push } from '../../services/push';
import { handshake, pull, snapshot } from '../../services/sync';
import type { TargetDb } from '../../target/target-db';

/** Handshake, push, snapshots of the tables the handshake names, pulls (docs/protocol.md). */
export async function syncDataRoutes(app: FastifyInstance, { db, target }: { db: Db; target: TargetDb }) {
  app.post('/sync/v1/handshake', async (req): Promise<HandshakeResult> => {
    const auth = requireDevice(db, req);
    return handshake(db, target, auth, parse(handshakeSchema, req.body));
  });

  app.post('/sync/v1/snapshot', async (req): Promise<SnapshotResult> => {
    const auth = requireDevice(db, req);
    return snapshot(db, target, auth, parse(snapshotSchema, req.body));
  });

  app.post('/sync/v1/pull', async (req): Promise<PullResult> => {
    const auth = requireDevice(db, req);
    return pull(db, target, auth, parse(pullSchema, req.body));
  });

  app.post('/sync/v1/push', async (req): Promise<PushResult> => {
    const auth = requireDevice(db, req);
    return push(db, target, auth, parse(pushSchema, req.body));
  });
}
