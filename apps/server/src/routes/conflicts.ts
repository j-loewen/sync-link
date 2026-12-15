import type { FastifyInstance } from 'fastify';
import { conflictListSchema, resolveConflictSchema } from '@sync-link/protocol';
import type { Db } from '../db';
import { parse } from '../lib/errors';
import { requireAdmin } from '../plugins/auth';
import { listConflicts, openConflictCount, resolveConflict } from '../services/conflicts';
import type { TargetDb } from '../target/target-db';

/** Admin API: conflicts left to the admin ("Decide manually"). */
export async function conflictRoutes(app: FastifyInstance, { db, target }: { db: Db; target: TargetDb }) {
  app.addHook('onRequest', async (req) => {
    requireAdmin(req);
  });

  app.get('/api/conflicts', async (req) => listConflicts(db, parse(conflictListSchema, req.query).state));
  app.get('/api/conflicts/count', async () => ({ open: openConflictCount(db) }));
  app.post<{ Params: { id: string } }>('/api/conflicts/:id/resolve', async (req) => resolveConflict(db, target, req.params.id, parse(resolveConflictSchema, req.body).use));
}
