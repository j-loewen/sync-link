import { randomUUID } from 'node:crypto';
import { asc, count, desc, eq, inArray, sql } from 'drizzle-orm';
import type { CreateProfileInput, ProfileDto, ProfileSummaryDto, ProfileTable, PublishState } from '@sync-link/protocol';
import { createProfileSchema } from '@sync-link/protocol';
import type { Db } from '../db';
import { profiles, profileVersions, syncUsers, type ProfileRow, type ProfileVersionRow } from '../db/schema';
import { badRequest, conflict, notFound } from '../lib/errors';

const userCount = (db: Db) =>
  db.select({ profileId: syncUsers.profileId, n: count() }).from(syncUsers).groupBy(syncUsers.profileId).all();

export function listProfiles(db: Db): ProfileSummaryDto[] {
  const counts = new Map(userCount(db).map((r) => [r.profileId, r.n]));
  return db
    .select()
    .from(profiles)
    .orderBy(asc(sql`lower(${profiles.name})`))
    .all()
    .map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      tableCount: p.draft.length,
      userCount: counts.get(p.id) ?? 0,
      updatedAt: p.updatedAt.toISOString(),
      published: publishState(db, p),
    }));
}

export function findProfile(db: Db, id: string): ProfileRow {
  const row = db.select().from(profiles).where(eq(profiles.id, id)).get();
  if (!row) throw notFound('No such profile', 'profile_not_found');
  return row;
}

export const assertProfileExists = (db: Db, id: string) => {
  if (!db.select({ id: profiles.id }).from(profiles).where(eq(profiles.id, id)).get()) {
    throw badRequest('No such profile', 'profile_not_found');
  }
};

export function getProfile(db: Db, id: string): ProfileDto {
  const p = findProfile(db, id);
  const users = db.select({ id: syncUsers.id }).from(syncUsers).where(eq(syncUsers.profileId, id)).all();
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    tables: p.draft,
    userIds: users.map((u) => u.id),
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
    published: publishState(db, p),
  };
}

export const latestVersion = (db: Db, profileId: string): ProfileVersionRow | undefined =>
  db.select().from(profileVersions).where(eq(profileVersions.profileId, profileId)).orderBy(desc(profileVersions.version)).limit(1).get();

function publishState(db: Db, p: ProfileRow): PublishState | null {
  const latest = latestVersion(db, p.id);
  if (!latest) return null;
  return { version: latest.version, publishedAt: latest.createdAt.toISOString(), draftChanged: JSON.stringify(latest.draft) !== JSON.stringify(p.draft) };
}

function assertNameFree(db: Db, name: string, exceptId?: string) {
  const existing = db.select({ id: profiles.id }).from(profiles).where(sql`lower(${profiles.name}) = lower(${name})`).get();
  if (existing && existing.id !== exceptId) throw conflict(`A profile called "${name}" exists already`, 'profile_name_taken');
}

export function createProfile(db: Db, input: CreateProfileInput): ProfileDto {
  const data = createProfileSchema.parse(input);
  assertNameFree(db, data.name);
  const id = randomUUID();
  db.insert(profiles).values({ id, name: data.name, description: data.description }).run();
  return getProfile(db, id);
}

/** Saves the draft as it is; validation issues never stop saving (they will stop publishing). */
export function saveProfile(db: Db, id: string, input: { name: string; description: string; tables: ProfileTable[] }): ProfileDto {
  findProfile(db, id);
  assertNameFree(db, input.name, id);
  db.update(profiles)
    .set({ name: input.name, description: input.description, draft: input.tables, updatedAt: new Date() })
    .where(eq(profiles.id, id))
    .run();
  return getProfile(db, id);
}

/** Its users keep their devices but have no profile afterwards. */
export function deleteProfile(db: Db, id: string) {
  const { changes } = db.delete(profiles).where(eq(profiles.id, id)).run();
  if (changes === 0) throw notFound('No such profile', 'profile_not_found');
}

/** Gives exactly these users this profile; users who had it and are not listed get none. */
export function setProfileUsers(db: Db, id: string, userIds: string[]): ProfileDto {
  findProfile(db, id);
  db.transaction((tx) => {
    if (userIds.length > 0) {
      const found = tx.select({ id: syncUsers.id }).from(syncUsers).where(inArray(syncUsers.id, userIds)).all();
      if (found.length !== new Set(userIds).size) throw badRequest('Unknown user', 'user_not_found');
    }
    tx.update(syncUsers).set({ profileId: null }).where(eq(syncUsers.profileId, id)).run();
    if (userIds.length > 0) tx.update(syncUsers).set({ profileId: id }).where(inArray(syncUsers.id, userIds)).run();
  });
  return getProfile(db, id);
}
