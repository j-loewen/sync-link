import type { FastifyInstance } from 'fastify';
import { installTrackingSchema, removeTrackingSchema, uninstallTrackingSchema } from '@sync-link/protocol';
import type { Db } from '../db';
import { parse } from '../lib/errors';
import { requireAdmin } from '../plugins/auth';
import { installTracking, removeTracking, trackingOverview, uninstallTracking } from '../services/tracking';
import type { TargetDb } from '../target/target-db';

/** Admin API: change tracking objects (triggers, `_sl_*` tables) in the target database. */
export async function trackingRoutes(app: FastifyInstance, { db, target }: { db: Db; target: TargetDb }) {
  app.addHook('onRequest', async (req) => {
    requireAdmin(req);
  });

  app.get('/api/tracking', async () => trackingOverview(db, target));
  app.post('/api/tracking/install', async (req) => installTracking(db, target, parse(installTrackingSchema, req.body).tables, req.log));
  app.post('/api/tracking/uninstall', async (req) => {
    const { tables, force } = parse(uninstallTrackingSchema, req.body);
    return uninstallTracking(db, target, tables, force, req.log);
  });
  app.post('/api/tracking/remove-all', async (req) => removeTracking(db, target, parse(removeTrackingSchema, req.body ?? {}).force, req.log));
}
