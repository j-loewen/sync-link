import type { FastifyInstance } from 'fastify';
import { testUserSourceSchema, userSourceConfigSchema } from '@sync-link/protocol';
import { parse } from '../lib/errors';
import { requireAdmin } from '../plugins/auth';
import type { UserSource } from '../services/user-source';

/** Admin API: the external user source (a query on the target database that returns users). */
export async function userSourceRoutes(app: FastifyInstance, { userSource }: { userSource: UserSource }) {
  app.addHook('onRequest', async (req) => {
    requireAdmin(req);
  });

  app.get('/api/user-source', async () => userSource.dto());
  /** Saves and refreshes right away (turned off: the external users are disabled). */
  app.put('/api/user-source', async (req) => userSource.save(parse(userSourceConfigSchema, req.body)));
  /** What a query would import; changes nothing. */
  app.post('/api/user-source/test', async (req) => userSource.test(parse(testUserSourceSchema, req.body).query));
  app.post('/api/user-source/refresh', async () => {
    await userSource.refresh();
    return userSource.dto();
  });
}
