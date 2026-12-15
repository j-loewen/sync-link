import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { APP_ID, PROTOCOL_VERSION, type SyncHealth } from '@sync-link/protocol';
import type { AppConfig } from './config';
import type { Db } from './db';
import { installErrorHandler } from './lib/errors';
import { syncAuthRoutes } from './routes/sync/auth';
import { syncDataRoutes } from './routes/sync/data';
import type { TargetDb } from './target/target-db';
import { childLogger, type Logger } from './logger';

/**
 * The sync listener (SYNC_PORT): the device protocol under /sync (see docs/protocol.md).
 * JSON only, no web UI and no cookies: devices authenticate with their device token.
 */
export async function buildSyncApp(config: AppConfig, db: Db, target: TargetDb, log: Logger) {
  const app = Fastify({
    loggerInstance: childLogger(log, 'sync'),
    trustProxy: config.trustProxy,
    // Push batches can be large; the client splits bigger outboxes into several batches.
    bodyLimit: 20 * 1024 * 1024,
  });
  installErrorHandler(app);

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'no-store');
    return payload;
  });

  await app.register(rateLimit, { global: false });

  app.get('/sync/health', async (): Promise<SyncHealth> => ({ ok: true, app: APP_ID, protocolVersions: [PROTOCOL_VERSION] }));

  await app.register(syncAuthRoutes, { db });
  await app.register(syncDataRoutes, { db, target });

  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'not_found', message: 'Not found' }));

  return app;
}
