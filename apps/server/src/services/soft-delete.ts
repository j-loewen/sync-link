import { asc, sql } from 'drizzle-orm';
import { resolveSoftDelete } from '@sync-link/core';
import type { DbSchema, PublishedSoftDelete, SoftDeleteDto, SoftDeleteSetting } from '@sync-link/protocol';
import type { Db } from '../db';
import { profiles } from '../db/schema';
import { HttpError } from '../lib/errors';
import type { TargetDb } from '../target/target-db';
import { latestVersion } from './profiles';
import { getSetting, setSetting } from './settings';

/**
 * The database's setting for deleted rows (core's soft-delete.ts says how it applies to tables).
 * Publishing writes what it gives for each table into the version, so devices only see a changed
 * setting once their profile is published again.
 */
const KEY = 'soft_delete';

export const softDeleteSetting = (db: Db): SoftDeleteSetting => getSetting<SoftDeleteSetting>(db, KEY) ?? { enabled: false, column: '', value: '' };

export async function getSoftDelete(db: Db, target: TargetDb): Promise<SoftDeleteDto> {
  const setting = softDeleteSetting(db);
  return { setting, outdated: await outdatedProfiles(db, target, setting) };
}

export async function saveSoftDelete(db: Db, target: TargetDb, setting: SoftDeleteSetting): Promise<SoftDeleteDto> {
  setSetting(db, KEY, setting);
  return getSoftDelete(db, target);
}

const rule = (s: PublishedSoftDelete | null | undefined) => JSON.stringify(s ? [s.column, s.value] : null);
const sameName = (a: string | null, b: string | null) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase();

/** Profiles whose latest version, published now with the same tables, would treat deleted rows differently. */
async function outdatedProfiles(db: Db, target: TargetDb, setting: SoftDeleteSetting): Promise<SoftDeleteDto['outdated']> {
  let database: DbSchema;
  try {
    database = await target.schema();
  } catch (err) {
    // Unknown while the database cannot be read; the page says that it cannot.
    if (err instanceof HttpError) return [];
    throw err;
  }
  return db
    .select({ id: profiles.id, name: profiles.name })
    .from(profiles)
    .orderBy(asc(sql`lower(${profiles.name})`))
    .all()
    .filter(({ id }) => {
      const version = latestVersion(db, id);
      return version?.draft.some((t) => {
        const dbTable = database.tables.find((d) => sameName(d.schema, t.schema) && sameName(d.name, t.name));
        const published = version.schema.tables.find((p) => sameName(p.source.schema, t.schema) && sameName(p.source.name, t.name));
        return dbTable && published && rule(resolveSoftDelete(t, dbTable, setting).softDelete) !== rule(published.softDelete);
      });
    });
}
