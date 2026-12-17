import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import { APP_ID, PROTOCOL_VERSION, type SyncHealth } from '@sync-link/protocol';
import type { AppConfig } from './config';
import type { Db } from './db';
import { installErrorHandler } from './lib/errors';
import type { AppServices } from './app-services';
import { syncAuthRoutes } from './routes/sync/auth';
import { syncDataRoutes } from './routes/sync/data';
import { installSyncLog } from './services/sync-log';
import { installSyncCors } from './plugins/cors';
import type { TargetDb } from './target/target-db';
import { childLogger, type Logger } from './logger';

/** Client messages are tiny (`auth` with a token is the largest). */
const LIVE_MAX_PAYLOAD = 4096;

/**
 * The sync listener (SYNC_PORT): the device protocol under /sync (see docs/protocol.md).
 * JSON only, no web UI and no cookies: devices authenticate with their device token.
 */
export async function buildSyncApp(config: AppConfig, db: Db, target: TargetDb, log: Logger, { live, userSource }: AppServices) {
  const app = Fastify({
    loggerInstance: childLogger(log, 'sync'),
    trustProxy: config.trustProxy,
    // Push batches can be large; the client splits bigger outboxes into several batches.
    bodyLimit: 20 * 1024 * 1024,
  });
  installErrorHandler(app);
  installSyncLog(app, db);
  installSyncCors(app, config.syncCorsOrigins);

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'no-store');
    return payload;
  });

  await app.register(rateLimit, { global: false });
  await app.register(websocket, {
    options: { maxPayload: LIVE_MAX_PAYLOAD },
    // Devices are told why (1001 shutting_down), then the WebSocket server stops.
    preClose(done) {
      live.close();
      // A moment for the close frames to go out; then whatever is left is cut.
      const server = this.websocketServer;
      setTimeout(
        () => {
          for (const socket of server.clients) socket.terminate();
          server.close(() => done());
        },
        server.clients.size > 0 ? 500 : 0,
      );
    },
  });

  app.get('/sync/health', async (): Promise<SyncHealth> => ({ ok: true, app: APP_ID, protocolVersions: [PROTOCOL_VERSION] }));

  await app.register(syncAuthRoutes, { db, live, userSource });
  await app.register(syncDataRoutes, { db, target, live });

  /** Live notifications: tells the device when to sync (docs/protocol.md, "Live notifications"). */
  app.get('/sync/v1/live', { websocket: true }, (socket, req) => live.accept(socket, req));

  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'not_found', message: 'Not found' }));

  return app;
}
