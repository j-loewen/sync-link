import type { FastifyInstance } from 'fastify';
import { DialectError } from '@sync-link/dialects';
import type { DatabaseStatus, DbSchema } from '@sync-link/protocol';
import { HttpError } from '../lib/errors';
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

  app.get('/api/database/schema', async (req): Promise<DbSchema> => {
    requireAdmin(req);
    const dialect = await target.use();
    try {
      return await dialect.introspect();
    } catch (err) {
      if (err instanceof DialectError) {
        void target.check();
        throw new HttpError(503, 'db_unavailable', err.message);
      }
      throw err;
    }
  });
}
