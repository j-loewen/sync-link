import type { FastifyInstance } from 'fastify';
import { deviceLoginSchema, type DeviceLoginResult, type DeviceMe } from '@sync-link/protocol';
import type { Db } from '../../db';
import { DUMMY_HASH } from '../../auth/password';
import { verifyUserPassword } from '../../auth/password-hashes';
import { forbidden, parse, unauthorized } from '../../lib/errors';
import type { LiveHub } from '../../live/hub';
import { requireDevice } from '../../plugins/device-auth';
import { deleteDevice, signInDevice } from '../../services/devices';
import { findSyncUserByUsername } from '../../services/sync-users';
import type { UserSource } from '../../services/user-source';

/** Device sign-in on the sync port. */
export async function syncAuthRoutes(app: FastifyInstance, { db, live, userSource }: { db: Db; live: LiveHub; userSource: UserSource }) {
  app.post(
    '/sync/v1/login',
    {
      config: {
        // Per address and username: many devices may share one address (company network).
        // preHandler: the body (username) is parsed by then.
        rateLimit: {
          hook: 'preHandler',
          max: 10,
          timeWindow: '1 minute',
          keyGenerator: (req) => `${req.ip}|${String((req.body as { username?: unknown } | undefined)?.username ?? '').toLowerCase()}`,
        },
      },
    },
    async (req): Promise<DeviceLoginResult> => {
      const input = parse(deviceLoginSchema, req.body);
      if (req.syncLog) req.syncLog.username = input.username;
      const check = async () => {
        const user = findSyncUserByUsername(db, input.username);
        // Unknown usernames are checked against a dummy hash, so both fail in the same time.
        const ok = await verifyUserPassword(user?.passwordHash ?? DUMMY_HASH, input.password);
        return { user, ok };
      };
      let { user, ok } = await check();
      // A user just added to the user source, a changed password, a user enabled again there:
      // fetch the users again (at most every 30 s) before saying no.
      if ((!user || !ok || (!user.enabled && user.source === 'external')) && (await userSource.refreshForSignIn())) ({ user, ok } = await check());
      if (!user || !ok) {
        req.log.warn({ username: input.username, ip: req.ip }, 'failed device sign-in');
        throw unauthorized('Wrong username or password', 'wrong_login');
      }
      if (!user.enabled) throw forbidden('This user is disabled', 'user_disabled');
      const { token, device } = signInDevice(db, user, {
        clientId: input.deviceId,
        name: input.deviceName,
        platform: input.platform,
        clientVersion: input.clientVersion,
        ip: req.ip,
      });
      req.log.info({ username: user.username, device: device.name }, 'device signed in');
      if (req.syncLog) {
        req.syncLog.device = { device, user };
        req.syncLog.details = { platform: input.platform, clientVersion: input.clientVersion };
      }
      // A live connection with the old token ends.
      live.recheck();
      return {
        token,
        device: { id: device.id, name: device.name },
        user: { id: user.id, username: user.username, displayName: user.displayName },
      };
    },
  );

  app.get('/sync/v1/me', async (req): Promise<DeviceMe> => {
    const { device, user } = requireDevice(db, req);
    return { device: { id: device.id, name: device.name }, user: { id: user.id, username: user.username, displayName: user.displayName } };
  });

  /** Signs the device out: its token stops working (the app forgets the user). */
  app.post('/sync/v1/logout', async (req, reply) => {
    const { device } = requireDevice(db, req);
    deleteDevice(db, device.id);
    live.recheck();
    return reply.code(204).send();
  });
}
