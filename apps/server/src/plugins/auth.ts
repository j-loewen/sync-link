import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { CSRF_HEADER, CSRF_HEADER_VALUE } from '@sync-link/protocol';
import type { AppConfig } from '../config';
import type { Db } from '../db';
import { getSession, SESSION_COOKIE, type ActiveSession } from '../auth/sessions';
import { forbidden, unauthorized } from '../lib/errors';

declare module 'fastify' {
  interface FastifyRequest {
    auth: ActiveSession | null;
    sessionToken: string | null;
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function setSessionCookie(reply: FastifyReply, config: AppConfig, token: string, expires: Date) {
  reply.setCookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'strict', secure: config.cookieSecure, path: '/', expires });
}

export function clearSessionCookie(reply: FastifyReply, config: AppConfig) {
  reply.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'strict', secure: config.cookieSecure, path: '/' });
}

/** Returns the signed-in admin session or throws 401. Every admin API route except /api/auth/* and /api/health uses it. */
export function requireAdmin(req: FastifyRequest): ActiveSession {
  if (!req.auth) throw unauthorized();
  return req.auth;
}

/** Reads the session cookie of /api requests on the admin port and enforces the CSRF header. */
async function authPlugin(app: FastifyInstance, { db, config }: { db: Db; config: AppConfig }) {
  app.decorateRequest('auth', null);
  app.decorateRequest('sessionToken', null);

  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;

    // CSRF: browsers cannot add a custom header cross-site without a CORS preflight, which we never allow.
    if (!SAFE_METHODS.has(req.method) && req.headers[CSRF_HEADER] !== CSRF_HEADER_VALUE) {
      throw forbidden('Missing client header', 'csrf');
    }

    const token = req.cookies[SESSION_COOKIE];
    if (!token) return;
    const auth = getSession(db, token, config.sessionDays);
    if (!auth) {
      clearSessionCookie(reply, config);
      return;
    }
    req.auth = auth;
    req.sessionToken = token;
    if (auth.renewedUntil) setSessionCookie(reply, config, token, auth.renewedUntil);
  });
}

export default fp(authPlugin, { name: 'auth', dependencies: ['@fastify/cookie'] });
