import { and, count, eq, gte, isNotNull } from 'drizzle-orm';
import { sendsToClient } from '@sync-link/core';
import type { DashboardDatabase, DashboardDto, DashboardProblem, DashboardProfile } from '@sync-link/protocol';
import type { Db } from '../db';
import { devices, profiles, syncUsers } from '../db/schema';
import type { TargetDb } from '../target/target-db';
import { openConflictCount } from './conflicts';
import { recentlySynced } from './devices';
import type { Maintenance } from './maintenance';
import { latestVersion, listProfiles } from './profiles';
import { lastDay, listSyncLog } from './sync-log';
import type { UserSource } from './user-source';

const sameName = (a: string | null, b: string | null) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase();

/** How many entries the dashboard's lists show. */
const RECENT_SYNCS = 8;
const RECENT_ERRORS = 5;

/** Profiles users have, and how many of their devices run the latest version. */
function profileRollout(db: Db): DashboardProfile[] {
  const rows = db
    .select({ profileId: syncUsers.profileId, syncedProfileId: devices.syncedProfileId, syncedVersion: devices.syncedVersion })
    .from(devices)
    .innerJoin(syncUsers, eq(syncUsers.id, devices.userId))
    .where(and(isNotNull(syncUsers.profileId), eq(devices.blocked, false)))
    .all();
  return listProfiles(db)
    .filter((p) => p.userCount > 0)
    .map((p) => {
      const version = p.published?.version ?? null;
      const own = rows.filter((r) => r.profileId === p.id);
      const upToDate = version === null ? 0 : own.filter((r) => r.syncedProfileId === p.id && r.syncedVersion === version).length;
      return { id: p.id, name: p.name, version, devices: own.length, upToDate };
    });
}

/** GET /api/dashboard: numbers and what needs the admin's attention now. */
export async function dashboard(
  db: Db,
  target: TargetDb,
  deps: { online: ReadonlySet<string>; userSource: UserSource; maintenance: Maintenance },
  now = Date.now(),
): Promise<DashboardDto> {
  const day = new Date(now - 86_400_000);
  const n = (q: { n: number } | undefined) => q?.n ?? 0;
  const deviceCounts = {
    total: n(db.select({ n: count() }).from(devices).get()),
    online: deps.online.size,
    syncedToday: n(db.select({ n: count() }).from(devices).where(gte(devices.lastSyncAt, day)).get()),
    blocked: n(db.select({ n: count() }).from(devices).where(eq(devices.blocked, true)).get()),
  };
  const users = {
    total: n(db.select({ n: count() }).from(syncUsers).get()),
    disabled: n(db.select({ n: count() }).from(syncUsers).where(eq(syncUsers.enabled, false)).get()),
  };
  const log = lastDay(db, now);

  const problems: DashboardProblem[] = [];
  const status = target.status();
  const database: DashboardDatabase = { state: status.state, type: status.type, error: status.error, tracking: null };
  if (status.state !== 'connected') {
    problems.push({ kind: 'database', state: status.state, error: status.error });
  } else {
    // Tables of published profiles that are not tracked (or broken): their changes do not reach devices.
    try {
      const info = await target.run((d) => d.trackingStatus());
      const changes = info.tables.map((tr) => tr.lastChangeAt).filter((at): at is string => at !== null);
      database.tracking = {
        tables: info.tables.filter((tr) => tr.state === 'ok').length,
        broken: info.tables.filter((tr) => tr.state !== 'ok').length,
        version: info.version,
        lastChangeAt: changes.length > 0 ? changes.reduce((a, b) => (Date.parse(a) >= Date.parse(b) ? a : b)) : null,
      };
      const used = db
        .select({ id: profiles.id })
        .from(profiles)
        .innerJoin(syncUsers, and(eq(syncUsers.profileId, profiles.id), isNotNull(syncUsers.profileId)))
        .groupBy(profiles.id)
        .all()
        .flatMap((p) => latestVersion(db, p.id)?.schema.tables ?? [])
        // Tables devices only send to need no tracking.
        .filter((t) => sendsToClient(t.direction));
      const broken = new Set(
        used
          .filter((t) => !info.tables.some((tr) => tr.state === 'ok' && sameName(tr.schema, t.source.schema) && sameName(tr.name, t.source.name)))
          .map((t) => `${t.source.schema ?? ''}.${t.source.name}`.toLowerCase()),
      );
      if (broken.size > 0) problems.push({ kind: 'tracking', tables: broken.size });
    } catch {
      // The database went away just now: the next look shows it.
    }
  }
  const source = deps.userSource.dto();
  if (source.config.enabled && source.lastRefresh && !source.lastRefresh.ok) problems.push({ kind: 'user_source', error: source.lastRefresh.error });
  const conflicts = openConflictCount(db);
  if (conflicts > 0) problems.push({ kind: 'conflicts', count: conflicts });
  if (log.errorDevices > 0) problems.push({ kind: 'device_errors', devices: log.errorDevices, errors: log.deviceErrors });

  return {
    devices: deviceCounts,
    users,
    last24h: { syncs: log.syncs, pushes: log.pushes, changesPulled: log.changesPulled, errors: log.errors, failedSignIns: log.failedSignIns },
    problems,
    lastPrune: deps.maintenance.lastPrune(),
    conflicts,
    recentSyncs: recentlySynced(db, deps.online, RECENT_SYNCS),
    recentErrors: listSyncLog(db, { errors: true, limit: RECENT_ERRORS }).entries,
    profiles: profileRollout(db),
    database,
  };
}

