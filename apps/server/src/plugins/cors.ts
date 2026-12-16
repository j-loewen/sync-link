import type { FastifyInstance } from 'fastify';

/**
 * CORS for the sync API, so apps in a browser or WebView (Cordova: https://localhost on Android,
 * app://localhost on iOS) can call it. Devices send a bearer token and never cookies, so no
 * credentials are allowed and '*' is safe. The WebSocket (/sync/v1/live) is not subject to CORS.
 */
export function installSyncCors(app: FastifyInstance, origins: '*' | string[]) {
  if (origins !== '*' && origins.length === 0) return;
  const allowed = (origin: string) => origins === '*' || origins.includes(origin.toLowerCase());

  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin;
    if (!origin) return;
    if (origins !== '*') reply.header('Vary', 'Origin');
    if (!allowed(origin)) return;
    reply.header('Access-Control-Allow-Origin', origins === '*' ? '*' : origin);
    // Preflight of a request with a token or a JSON body.
    if (req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
      return reply
        .header('Access-Control-Allow-Methods', 'GET, POST')
        .header('Access-Control-Allow-Headers', 'Authorization, Content-Type')
        .header('Access-Control-Max-Age', '600')
        .code(204)
        .send();
    }
  });
}
