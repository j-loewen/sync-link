import type { FastifyInstance } from 'fastify';
import { createSyncUserSchema, putVariablesSchema, updateDeviceSchema, updateSyncUserSchema } from '@sync-link/protocol';
import type { Db } from '../db';
import { parse } from '../lib/errors';
import { requireAdmin } from '../plugins/auth';
import { deleteDevice, listDevices, updateDevice } from '../services/devices';
import { createSyncUser, deleteSyncUser, getSyncUser, listSyncUsers, updateSyncUser } from '../services/sync-users';
import { listVariables, replaceVariables } from '../services/variables';

type IdParams = { Params: { id: string } };

/** Admin API: sync users, user variables and devices. */
export async function userRoutes(app: FastifyInstance, { db }: { db: Db }) {
  // Everything here is for the signed-in admin only.
  app.addHook('onRequest', async (req) => {
    requireAdmin(req);
  });

  app.get('/api/variables', async () => listVariables(db));
  app.put('/api/variables', async (req) => replaceVariables(db, parse(putVariablesSchema, req.body)));

  app.get('/api/users', async () => listSyncUsers(db));
  app.post('/api/users', async (req, reply) => reply.code(201).send(await createSyncUser(db, parse(createSyncUserSchema, req.body))));
  app.get<IdParams>('/api/users/:id', async (req) => getSyncUser(db, req.params.id));
  app.patch<IdParams>('/api/users/:id', async (req) => updateSyncUser(db, req.params.id, parse(updateSyncUserSchema, req.body)));
  app.delete<IdParams>('/api/users/:id', async (req, reply) => {
    deleteSyncUser(db, req.params.id);
    return reply.code(204).send();
  });
  app.get<IdParams>('/api/users/:id/devices', async (req) => {
    getSyncUser(db, req.params.id);
    return listDevices(db, req.params.id);
  });

  app.get('/api/devices', async () => listDevices(db));
  app.patch<IdParams>('/api/devices/:id', async (req) => updateDevice(db, req.params.id, parse(updateDeviceSchema, req.body)));
  /** Revoke: the device has to sign in again. */
  app.delete<IdParams>('/api/devices/:id', async (req, reply) => {
    deleteDevice(db, req.params.id);
    return reply.code(204).send();
  });
}
