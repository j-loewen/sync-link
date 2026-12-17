import type { FastifyInstance } from 'fastify';
import {
  createProfileSchema,
  importProfilesSchema,
  previewTableSchema,
  publishProfileSchema,
  saveProfileSchema,
  setProfileUsersSchema,
  validateProfileSchema,
  type DbSchema,
  type ProfileIssue,
  type ProfileValidation,
} from '@sync-link/protocol';
import type { Db } from '../db';
import { HttpError, parse } from '../lib/errors';
import { requireAdmin } from '../plugins/auth';
import { previewTable } from '../services/preview';
import { checkProfile } from '../services/profile-check';
import { getVersion, listVersions, publishProfile, restoreVersion } from '../services/profile-versions';
import { exportProfiles, importProfiles } from '../services/profile-transfer';
import { createProfile, deleteProfile, getProfile, listProfiles, saveProfile, setProfileUsers } from '../services/profiles';
import type { LiveHub } from '../live/hub';
import type { TargetDb } from '../target/target-db';

type IdParams = { Params: { id: string } };
type VersionParams = { Params: { id: string; version: string } };

/** Admin API: sync profiles (drafts), their validation, preview, published versions. */
export async function profileRoutes(app: FastifyInstance, { db, target, live }: { db: Db; target: TargetDb; live: LiveHub }) {
  app.addHook('onRequest', async (req) => {
    requireAdmin(req);
  });

  app.get('/api/profiles', async () => listProfiles(db));
  app.post('/api/profiles', async (req, reply) => reply.code(201).send(createProfile(db, parse(createProfileSchema, req.body))));
  /** The saved drafts as a file's content, and back. Importing changes drafts only: nothing to tell devices. */
  app.get('/api/profiles/export', async () => exportProfiles(db));
  app.get<IdParams>('/api/profiles/:id/export', async (req) => exportProfiles(db, req.params.id));
  app.post('/api/profiles/import', async (req) => importProfiles(db, parse(importProfilesSchema, req.body)));

  app.get<IdParams>('/api/profiles/:id', async (req) => getProfile(db, req.params.id));
  app.put<IdParams>('/api/profiles/:id', async (req) => saveProfile(db, req.params.id, parse(saveProfileSchema, req.body)));
  app.delete<IdParams>('/api/profiles/:id', async (req, reply) => {
    deleteProfile(db, req.params.id);
    live.notifyAll();
    return reply.code(204).send();
  });
  app.put<IdParams>('/api/profiles/:id/users', async (req) => {
    const result = setProfileUsers(db, req.params.id, parse(setProfileUsersSchema, req.body).userIds);
    // Users who joined and users who left.
    live.notifyAll();
    return result;
  });

  /** Checks tables as the editor has them (saved or not) against the database and the user variables. */
  app.post('/api/profiles/validate', async (req): Promise<ProfileValidation> => {
    const { tables } = parse(validateProfileSchema, req.body);
    let database: DbSchema | null = null;
    try {
      database = await target.schema();
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
    }
    let issues: ProfileIssue[];
    try {
      issues = await checkProfile(db, target, tables, database);
    } catch (err) {
      // The database failed while checking filters: report what can be checked without it.
      if (!(err instanceof HttpError)) throw err;
      database = null;
      issues = await checkProfile(db, target, tables, null);
    }
    return { issues, databaseChecked: database !== null };
  });

  /** The rows a user's device would get of a table as edited. */
  app.post('/api/profiles/preview', async (req) => previewTable(db, target, parse(previewTableSchema, req.body)));

  app.post<IdParams>('/api/profiles/:id/publish', async (req) => {
    const result = await publishProfile(db, target, req.params.id, parse(publishProfileSchema, req.body ?? {}));
    if (result.published) live.notifyProfile(req.params.id);
    return result;
  });
  app.get<IdParams>('/api/profiles/:id/versions', async (req) => listVersions(db, req.params.id));
  app.get<VersionParams>('/api/profiles/:id/versions/:version', async (req) => getVersion(db, req.params.id, Number(req.params.version)));
  app.post<VersionParams>('/api/profiles/:id/versions/:version/restore', async (req) => restoreVersion(db, req.params.id, Number(req.params.version)));
}
