import type { FastifyInstance } from 'fastify';
import { syncLogQuerySchema } from '@sync-link/protocol';
import type { AppServices } from '../app-services';
import type { Db } from '../db';
import { parse } from '../lib/errors';
import { requireAdmin } from '../plugins/auth';
import { dashboard } from '../services/dashboard';
import { listSyncLog } from '../services/sync-log';
import type { TargetDb } from '../target/target-db';

/** Admin API: dashboard, sync log, pruning of recorded deletes. */
export async function monitoringRoutes(app: FastifyInstance, { db, target, services }: { db: Db; target: TargetDb; services: AppServices }) {
  app.addHook('onRequest', async (req) => {
    requireAdmin(req);
  });

  app.get('/api/dashboard', async () =>
    dashboard(db, target, { online: services.live.onlineDevices(), userSource: services.userSource, maintenance: services.maintenance }),
  );
  app.get('/api/sync-log', async (req) => listSyncLog(db, parse(syncLogQuerySchema, req.query)));
  /** Prunes now (it also runs every hour). */
  app.post('/api/tracking/prune', async () => services.maintenance.pruneTracking());
}
