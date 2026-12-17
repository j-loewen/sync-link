import { randomUUID } from 'node:crypto';
import { and, desc, eq, max } from 'drizzle-orm';
import { buildPublishedSchema, diffSchemas } from '@sync-link/core';
import type { ProfileDto, ProfileVersionDto, ProfileVersionSummaryDto, PublishResult } from '@sync-link/protocol';
import type { Db } from '../db';
import { profiles, profileVersions, type ProfileVersionRow } from '../db/schema';
import { conflict, notFound } from '../lib/errors';
import type { TargetDb } from '../target/target-db';
import { checkProfile } from './profile-check';
import { findProfile, getProfile, latestVersion } from './profiles';
import { softDeleteSetting } from './soft-delete';

/**
 * Publishes the saved draft as the next version, checked against the database as it is now.
 * Errors refuse it (409 profile_invalid, the issues in `details`); a draft that gives exactly
 * the latest version creates none. `dryRun` reports what would happen.
 */
export async function publishProfile(db: Db, target: TargetDb, id: string, { dryRun }: { dryRun: boolean }): Promise<PublishResult> {
  const profile = findProfile(db, id);
  const database = await target.schema({ fresh: true });
  const issues = await checkProfile(db, target, profile.draft, database);
  const latest = latestVersion(db, id);
  if (issues.some((i) => i.severity === 'error')) {
    if (dryRun) return { issues, changes: null, unchanged: false, published: false, version: latest?.version ?? null };
    throw conflict('The profile has errors: fix them before publishing', 'profile_invalid', { issues });
  }
  const schema = buildPublishedSchema(profile.draft, database, softDeleteSetting(db));
  const changes = diffSchemas(latest?.schema ?? null, schema);
  const unchanged = latest !== undefined && JSON.stringify(latest.schema) === JSON.stringify(schema);
  if (dryRun || unchanged) return { issues, changes, unchanged, published: false, version: latest?.version ?? null };

  const version = db.transaction((tx) => {
    const next = (tx.select({ v: max(profileVersions.version) }).from(profileVersions).where(eq(profileVersions.profileId, id)).get()?.v ?? 0) + 1;
    tx.insert(profileVersions).values({ id: randomUUID(), profileId: id, version: next, draft: profile.draft, schema }).run();
    return next;
  });
  return { issues, changes, unchanged: false, published: true, version };
}

const summary = (v: ProfileVersionRow): ProfileVersionSummaryDto => ({ version: v.version, createdAt: v.createdAt.toISOString(), tableCount: v.schema.tables.length });

/** Newest first. */
export function listVersions(db: Db, profileId: string): ProfileVersionSummaryDto[] {
  findProfile(db, profileId);
  return db.select().from(profileVersions).where(eq(profileVersions.profileId, profileId)).orderBy(desc(profileVersions.version)).all().map(summary);
}

function findVersion(db: Db, profileId: string, version: number): ProfileVersionRow {
  const row = Number.isInteger(version)
    ? db.select().from(profileVersions).where(and(eq(profileVersions.profileId, profileId), eq(profileVersions.version, version))).get()
    : undefined;
  if (!row) throw notFound('No such version', 'version_not_found');
  return row;
}

/** A version and what it changed compared to the one before. */
export function getVersion(db: Db, profileId: string, version: number): ProfileVersionDto {
  findProfile(db, profileId);
  const row = findVersion(db, profileId, version);
  const previous = db
    .select()
    .from(profileVersions)
    .where(and(eq(profileVersions.profileId, profileId), eq(profileVersions.version, version - 1)))
    .get();
  return { ...summary(row), schema: row.schema, changes: diffSchemas(previous?.schema ?? null, row.schema) };
}

/** Makes a version's draft the draft again (publishing it then creates a new version). */
export function restoreVersion(db: Db, profileId: string, version: number): ProfileDto {
  findProfile(db, profileId);
  const row = findVersion(db, profileId, version);
  db.update(profiles).set({ draft: row.draft, updatedAt: new Date() }).where(eq(profiles.id, profileId)).run();
  return getProfile(db, profileId);
}
