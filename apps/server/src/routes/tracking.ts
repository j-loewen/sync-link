import type { FastifyInstance } from 'fastify';
import { installTrackingSchema, removeTrackingSchema, uninstallTrackingSchema } from '@sync-link/protocol';
import type { Db } from '../db';
import { parse } from '../lib/errors';
import type { LiveHub } from '../live/hub';
import { requireAdmin } from '../plugins/auth';
import { installTracking, removeTracking, trackingOverview, uninstallTracking } from '../services/tracking';
import type { TargetDb } from '../target/target-db';

/** Admin API: change tracking objects (triggers, `_sl_*` tables) in the target database. */
export async function trackingRoutes(app: FastifyInstance, { db, target, live }: { db: Db; target: TargetDb; live: LiveHub }) {
  app.addHook('onRequest', async (req) => {
    requireAdmin(req);
  });

  // Devices load the tables of changed tracking again: they are told after every change (also
  // after a failed one, which may have changed some of the tables).
  app.get('/api/tracking', async () => trackingOverview(db, target));
  app.post('/api/tracking/install', async (req) => {
    const { tables } = parse(installTrackingSchema, req.body);
    try {
      return await installTracking(db, target, tables, req.log);
    } finally {
      live.notifyAll();
    }
  });
  app.post('/api/tracking/uninstall', async (req) => {
    const { tables, force } = parse(uninstallTrackingSchema, req.body);
    try {
      return await uninstallTracking(db, target, tables, force, req.log);
    } finally {
      live.notifyAll();
    }
  });
  app.post('/api/tracking/remove-all', async (req) => {
    const { force } = parse(removeTrackingSchema, req.body ?? {});
    try {
      return await removeTracking(db, target, force, req.log);
    } finally {
      live.notifyAll();
    }
  });
}
