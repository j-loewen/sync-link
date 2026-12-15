import type { TableRefInput, TrackingOverview, TrackingTableDto } from '@sync-link/protocol';
import { tableRefSchema } from '@sync-link/protocol';
import type { Db } from '../db';
import { profiles } from '../db/schema';
import { conflict } from '../lib/errors';
import type { Logger } from '../logger';
import type { TargetDb } from '../target/target-db';
import { latestVersion } from './profiles';

type TableRef = { schema: string | null; name: string };
const key = (t: TableRef) => `${t.schema ?? ''}.${t.name}`.toLowerCase();

/** Which profiles use which table: in their draft or in their latest published version. */
export function tableUsage(db: Db): Map<string, { id: string; name: string }[]> {
  const usage = new Map<string, { id: string; name: string }[]>();
  for (const p of db.select().from(profiles).all()) {
    const tables = new Set([...p.draft.map(key), ...(latestVersion(db, p.id)?.schema.tables.map((t) => key(t.source)) ?? [])]);
    for (const k of tables) usage.set(k, [...(usage.get(k) ?? []), { id: p.id, name: p.name }]);
  }
  return usage;
}

/** Every table of the database with its tracking state, and tracked tables that are gone. */
export async function trackingOverview(db: Db, target: TargetDb): Promise<TrackingOverview> {
  const schema = await target.schema({ fresh: true });
  const info = await target.run((d) => d.trackingStatus());
  const usage = tableUsage(db);
  const tracked = new Map(info.tables.map((t) => [key(t), t]));
  const tables: TrackingTableDto[] = schema.tables.map((t) => {
    const tr = tracked.get(key(t));
    tracked.delete(key(t));
    return {
      schema: t.schema,
      name: t.name,
      state: tr?.state ?? 'not_tracked',
      hasPrimaryKey: t.primaryKey.length > 0,
      sinceVersion: tr?.sinceVersion ?? null,
      lastChangeAt: tr?.lastChangeAt ?? null,
      deletedRows: tr?.deletedRows ?? null,
      profiles: usage.get(key(t)) ?? [],
    };
  });
  for (const tr of tracked.values()) {
    tables.push({ schema: tr.schema, name: tr.name, state: tr.state, hasPrimaryKey: false, sinceVersion: tr.sinceVersion, lastChangeAt: tr.lastChangeAt, deletedRows: tr.deletedRows, profiles: usage.get(key(tr)) ?? [] });
  }
  tables.sort((a, b) => a.name.localeCompare(b.name));
  return { installed: info.installed, installationId: info.installationId, version: info.version, prunedVersion: info.prunedVersion, problem: info.problem, tables };
}

/** Tracks (or repairs) tables, one after the other. */
export async function installTracking(db: Db, target: TargetDb, tables: TableRefInput[], log: Logger): Promise<TrackingOverview> {
  for (const input of tables) {
    const table = tableRefSchema.parse(input);
    await target.run((d) => d.installTracking(table));
    log.info({ table: table.name }, 'change tracking installed');
  }
  return trackingOverview(db, target);
}

function refuseUsed(db: Db, tables: TableRef[]) {
  const usage = tableUsage(db);
  const used = tables.flatMap((t) => {
    const p = usage.get(key(t));
    return p ? [{ name: t.name, profiles: p.map((x) => x.name) }] : [];
  });
  if (used.length > 0) {
    throw conflict(`Profiles use ${used.map((u) => u.name).join(', ')}: their devices would no longer get its changes`, 'table_in_use', { tables: used });
  }
}

/** Stops tracking tables; tables of profiles only with `force`. */
export async function uninstallTracking(db: Db, target: TargetDb, tables: TableRefInput[], force: boolean, log: Logger): Promise<TrackingOverview> {
  const refs = tables.map((t) => tableRefSchema.parse(t));
  if (!force) refuseUsed(db, refs);
  for (const table of refs) {
    await target.run((d) => d.uninstallTracking(table));
    log.info({ table: table.name }, 'change tracking removed');
  }
  return trackingOverview(db, target);
}

/** Removes every sync-link object from the database. */
export async function removeTracking(db: Db, target: TargetDb, force: boolean, log: Logger): Promise<TrackingOverview> {
  if (!force) refuseUsed(db, (await target.run((d) => d.trackingStatus())).tables);
  await target.run((d) => d.removeTracking());
  log.warn('all sync-link objects removed from the database');
  return trackingOverview(db, target);
}
