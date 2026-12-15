import type { FastifyInstance } from 'fastify';
import { handshakeSchema, pullSchema, snapshotSchema, type HandshakeResult, type PullResult, type SnapshotResult } from '@sync-link/protocol';
import type { Db } from '../../db';
import { parse } from '../../lib/errors';
import { requireDevice } from '../../plugins/device-auth';
import { handshake, pull, snapshot } from '../../services/sync';
import type { TargetDb } from '../../target/target-db';

/** Getting data: handshake, then snapshots of the tables it names, then pulls (docs/protocol.md). */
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
}
