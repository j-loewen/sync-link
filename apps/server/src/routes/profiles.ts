import type { FastifyInstance } from 'fastify';
import { validateProfile } from '@sync-link/core';
import { createProfileSchema, saveProfileSchema, setProfileUsersSchema, validateProfileSchema, type DbSchema, type ProfileValidation } from '@sync-link/protocol';
import type { Db } from '../db';
import { HttpError, parse } from '../lib/errors';
import { requireAdmin } from '../plugins/auth';
import { createProfile, deleteProfile, getProfile, listProfiles, saveProfile, setProfileUsers } from '../services/profiles';
import { listVariables } from '../services/variables';
import type { TargetDb } from '../target/target-db';

type IdParams = { Params: { id: string } };

/** Admin API: sync profiles (drafts) and their validation. */
export async function profileRoutes(app: FastifyInstance, { db, target }: { db: Db; target: TargetDb }) {
  app.addHook('onRequest', async (req) => {
    requireAdmin(req);
  });

  app.get('/api/profiles', async () => listProfiles(db));
  app.post('/api/profiles', async (req, reply) => reply.code(201).send(createProfile(db, parse(createProfileSchema, req.body))));
  app.get<IdParams>('/api/profiles/:id', async (req) => getProfile(db, req.params.id));
  app.put<IdParams>('/api/profiles/:id', async (req) => saveProfile(db, req.params.id, parse(saveProfileSchema, req.body)));
  app.delete<IdParams>('/api/profiles/:id', async (req, reply) => {
    deleteProfile(db, req.params.id);
    return reply.code(204).send();
  });
  app.put<IdParams>('/api/profiles/:id/users', async (req) => setProfileUsers(db, req.params.id, parse(setProfileUsersSchema, req.body).userIds));

  /** Checks tables as the editor has them (saved or not) against the database and the user variables. */
  app.post('/api/profiles/validate', async (req): Promise<ProfileValidation> => {
    const { tables } = parse(validateProfileSchema, req.body);
    let database: DbSchema | null = null;
    try {
      database = await target.schema();
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
    }
    const issues = validateProfile({ tables, database, userVariables: listVariables(db).map((v) => v.name) });
    return { issues, databaseChecked: database !== null };
  });
}
