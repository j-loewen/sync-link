import type { FastifyInstance } from 'fastify';
import type { DatabaseStatus, DbSchema } from '@sync-link/protocol';
import { requireAdmin } from '../plugins/auth';
import type { TargetDb } from '../target/target-db';

/** The target database: connection status and its structure (schema browser). */
export async function databaseRoutes(app: FastifyInstance, { target }: { target: TargetDb }) {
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
}
