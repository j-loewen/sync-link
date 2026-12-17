import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { sql } from 'drizzle-orm';
import { APP_ID, type AdminHealth } from '@sync-link/protocol';
import type { AppConfig } from './config';
import type { Db } from './db';
import { purgeExpiredSessions } from './auth/sessions';
import { installErrorHandler } from './lib/errors';
import authPlugin from './plugins/auth';
import { authRoutes } from './routes/auth';
import { databaseRoutes } from './routes/database';
import { userRoutes } from './routes/users';
import { userSourceRoutes } from './routes/user-source';
import { monitoringRoutes } from './routes/monitoring';
import { profileRoutes } from './routes/profiles';
import { conflictRoutes } from './routes/conflicts';
import { trackingRoutes } from './routes/tracking';
import type { AppServices } from './app-services';
import type { TargetDb } from './target/target-db';
import { childLogger, type Logger } from './logger';

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'", // Mantine injects style tags
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

/** The admin listener (ADMIN_PORT): the web UI and its JSON API under /api. Devices never use it. */
export async function buildAdminApp(config: AppConfig, db: Db, target: TargetDb, log: Logger, services: AppServices) {
  const { live, userSource } = services;
  const app = Fastify({
    loggerInstance: childLogger(log, 'admin'),
    trustProxy: config.trustProxy,
    bodyLimit: 5 * 1024 * 1024,
  });
  installErrorHandler(app);

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'same-origin');
    reply.header('X-Frame-Options', 'DENY');
    if (String(reply.getHeader('content-type') ?? '').startsWith('text/html')) reply.header('Content-Security-Policy', CSP);
    return payload;
  });

  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  await app.register(authPlugin, { db, config });

  app.get('/api/health', async (): Promise<AdminHealth> => {
    db.run(sql`select 1`);
    return { ok: true, app: APP_ID };
  });
  await app.register(authRoutes, { db, config });
  await app.register(databaseRoutes, { db, target });
  await app.register(userRoutes, { db, live });
  await app.register(userSourceRoutes, { userSource });
  await app.register(monitoringRoutes, { db, target, services });
  await app.register(profileRoutes, { db, target, live });
  await app.register(trackingRoutes, { db, target, live });
  await app.register(conflictRoutes, { db, target });

  const webDist = config.webDist;
  if (webDist && fs.existsSync(path.join(webDist, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: webDist,
      setHeaders: (res, filePath) => {
        // Vite emits content-hashed file names under /assets, so they can be cached forever.
        const hashed = filePath.includes(`${path.sep}assets${path.sep}`);
        res.header('Cache-Control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
  }

  app.setNotFoundHandler((req, reply) => {
    // SPA fallback: unknown non-API GETs get index.html so client-side routes work on reload.
    if (webDist && req.method === 'GET' && !req.url.startsWith('/api/')) {
      return reply.header('Cache-Control', 'no-cache').sendFile('index.html');
    }
    return reply.code(404).send({ error: 'not_found', message: 'Not found' });
  });

  purgeExpiredSessions(db);
  const housekeeping = setInterval(() => purgeExpiredSessions(db), 60 * 60 * 1000);
  housekeeping.unref();
  app.addHook('onClose', async () => clearInterval(housekeeping));

  return app;
}
