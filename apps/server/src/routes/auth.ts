import type { FastifyInstance, FastifyReply } from 'fastify';
import { changePasswordSchema, loginSchema, setupSchema, type AuthStatus } from '@sync-link/protocol';
import type { AppConfig } from '../config';
import type { Db } from '../db';
import { DUMMY_HASH, verifyPassword } from '../auth/password';
import { createSession, deleteAdminSessions, deleteSession } from '../auth/sessions';
import { badRequest, parse, unauthorized } from '../lib/errors';
import { clearSessionCookie, requireAdmin, setSessionCookie } from '../plugins/auth';
import { countAdmins, createFirstAdmin, findAdminByUsername, setAdminPassword, toAdminDto } from '../services/admins';

const authRateLimit = { rateLimit: { max: 10, timeWindow: '1 minute' } };

export async function authRoutes(app: FastifyInstance, { db, config }: { db: Db; config: AppConfig }) {
  const signIn = (reply: FastifyReply, adminId: string, userAgent: string | undefined) => {
    const { token, expiresAt } = createSession(db, adminId, config.sessionDays, userAgent);
    setSessionCookie(reply, config, token, expiresAt);
  };

  app.get('/api/auth/status', async (): Promise<AuthStatus> => ({ needsSetup: countAdmins(db) === 0 }));

  /** First start: whoever opens the web UI first creates the admin account. */
  app.post('/api/auth/setup', { config: authRateLimit }, async (req, reply) => {
    const input = parse(setupSchema, req.body);
    const admin = await createFirstAdmin(db, input);
    req.log.info({ username: admin.username }, 'admin account created');
    signIn(reply, admin.id, req.headers['user-agent']);
    return reply.code(201).send(toAdminDto(admin));
  });

  app.post('/api/auth/login', { config: authRateLimit }, async (req, reply) => {
    const input = parse(loginSchema, req.body);
    const admin = findAdminByUsername(db, input.username);
    // Unknown usernames are checked against a dummy hash, so both fail in the same time.
    const ok = await verifyPassword(admin?.passwordHash ?? DUMMY_HASH, input.password);
    if (!admin || !ok) {
      req.log.warn({ username: input.username, ip: req.ip }, 'failed admin sign-in');
      throw unauthorized('Wrong username or password', 'wrong_login');
    }
    signIn(reply, admin.id, req.headers['user-agent']);
    return toAdminDto(admin);
  });

  app.post('/api/auth/logout', async (req, reply) => {
    if (req.sessionToken) deleteSession(db, req.sessionToken);
    clearSessionCookie(reply, config);
    return reply.code(204).send();
  });

  app.get('/api/auth/me', async (req) => toAdminDto(requireAdmin(req).admin));

  app.post('/api/auth/password', { config: authRateLimit }, async (req, reply) => {
    const { admin } = requireAdmin(req);
    const input = parse(changePasswordSchema, req.body);
    if (!(await verifyPassword(admin.passwordHash, input.currentPassword))) {
      throw badRequest('The current password is wrong', 'wrong_password');
    }
    await setAdminPassword(db, admin.id, input.newPassword);
    deleteAdminSessions(db, admin.id, req.sessionToken ?? undefined);
    return reply.code(204).send();
  });
}
