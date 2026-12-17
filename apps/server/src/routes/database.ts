import type { FastifyInstance } from 'fastify';
import { softDeleteSettingSchema, type DatabaseStatus, type DbSchema, type SoftDeleteDto } from '@sync-link/protocol';
import type { Db } from '../db';
import { parse } from '../lib/errors';
import { requireAdmin } from '../plugins/auth';
import { getSoftDelete, saveSoftDelete } from '../services/soft-delete';
import type { TargetDb } from '../target/target-db';

/** The target database: connection status, its structure (schema browser), how it marks deleted rows. */
export async function databaseRoutes(app: FastifyInstance, { db, target }: { db: Db; target: TargetDb }) {
  app.get('/api/database', async (req): Promise<DatabaseStatus> => {
    requireAdmin(req);
    return target.status();
  });

  /** "Check connection" in the web UI: reconnects if needed. */
  app.post('/api/database/check', async (req): Promise<DatabaseStatus> => {
    requireAdmin(req);
    return target.check();
  });

  /** Always read fresh: the schema browser is where the admin looks after changing the database. */
  app.get('/api/database/schema', async (req): Promise<DbSchema> => {
    requireAdmin(req);
    return target.schema({ fresh: true });
  });

  app.get('/api/database/soft-delete', async (req): Promise<SoftDeleteDto> => {
    requireAdmin(req);
    return getSoftDelete(db, target);
  });

  /** Devices notice nothing before their profile is published again. */
  app.put('/api/database/soft-delete', async (req): Promise<SoftDeleteDto> => {
    requireAdmin(req);
    return saveSoftDelete(db, target, parse(softDeleteSettingSchema, req.body));
  });
}
