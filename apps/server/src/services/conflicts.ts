import { and, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { DialectError } from '@sync-link/dialects';
import type { ConflictDto, WireRow } from '@sync-link/protocol';
import type { Db } from '../db';
import { conflicts, devices, syncUsers, type ConflictRow } from '../db/schema';
import { conflict, notFound } from '../lib/errors';
import type { TargetDb } from '../target/target-db';

/** Most recent first; resolved ones: the last 200. */
export function listConflicts(db: Db, state: 'open' | 'resolved'): ConflictDto[] {
  const rows = db
    .select({ c: conflicts, username: syncUsers.username, deviceName: devices.name })
    .from(conflicts)
    .leftJoin(syncUsers, eq(syncUsers.id, conflicts.userId))
    .leftJoin(devices, eq(devices.id, conflicts.deviceId))
    .where(state === 'open' ? isNull(conflicts.resolvedAt) : isNotNull(conflicts.resolvedAt))
    .orderBy(state === 'open' ? desc(conflicts.createdAt) : desc(conflicts.resolvedAt))
    .limit(state === 'open' ? 10_000 : 200)
    .all();
  return rows.map(({ c, username, deviceName }) => toDto(c, username, deviceName));
}

export const openConflictCount = (db: Db): number =>
  db.select({ n: sql<number>`count(*)` }).from(conflicts).where(isNull(conflicts.resolvedAt)).get()?.n ?? 0;

function toDto(c: ConflictRow, username: string | null, deviceName: string | null): ConflictDto {
  return {
    id: c.id,
    createdAt: c.createdAt.toISOString(),
    resolvedAt: c.resolvedAt?.toISOString() ?? null,
    resolution: c.resolution,
    kind: c.kind,
    table: { schema: c.tableSchema, name: c.tableName },
    deviceTable: c.deviceTable,
    key: Object.fromEntries(c.key.map((k) => [k.column, k.value])) as WireRow,
    column: c.kind === 'update' ? (c.column?.name ?? null) : null,
    baseValue: c.baseValue ?? null,
    serverValue: c.serverValue ?? null,
    deviceValue: c.kind === 'update' ? (c.deviceValue ?? null) : null,
    user: c.userId && username !== null ? { id: c.userId, username } : null,
    device: c.deviceId && deviceName !== null ? { id: c.deviceId, name: deviceName } : null,
  };
}

/**
 * Decides an open conflict. `server`: the row stays as it is. `device`: the device's value is
 * written now (or the row deleted, or marked as deleted), as a change every device gets, the one that made it too.
 */
export async function resolveConflict(db: Db, target: TargetDb, id: string, use: 'server' | 'device'): Promise<ConflictDto> {
  const c = db.select().from(conflicts).where(eq(conflicts.id, id)).get();
  if (!c) throw notFound('No such conflict', 'conflict_not_found');
  if (c.resolvedAt) throw conflict('This conflict is decided already', 'conflict_resolved');
  if (use === 'device') {
    const table = { schema: c.tableSchema, name: c.tableName };
    await target.run((d) =>
      d.session(null, async (s) => {
        const row = await s.readRow(table, c.key, []);
        if (!row) {
          if (c.kind === 'delete') return;
          throw conflict('The row was deleted meanwhile: its device value cannot be used', 'row_gone');
        }
        try {
          const { column } = c;
          // A delete with a column marks the row as deleted.
          if (column) await s.change(() => s.update(table, row.key, [{ column: column.name, type: column.type, value: c.deviceValue ?? null }]));
          else await s.change(() => s.delete(table, row.key));
        } catch (err) {
          if (err instanceof DialectError && err.code === 'write_failed') throw conflict(`The database refused it: ${err.message}`, 'write_failed');
          throw err;
        }
      }),
    );
  }
  db.update(conflicts)
    .set({ resolvedAt: new Date(), resolution: use })
    .where(and(eq(conflicts.id, id), isNull(conflicts.resolvedAt)))
    .run();
  return listConflictById(db, id);
}

function listConflictById(db: Db, id: string): ConflictDto {
  const row = db
    .select({ c: conflicts, username: syncUsers.username, deviceName: devices.name })
    .from(conflicts)
    .leftJoin(syncUsers, eq(syncUsers.id, conflicts.userId))
    .leftJoin(devices, eq(devices.id, conflicts.deviceId))
    .where(eq(conflicts.id, id))
    .get()!;
  return toDto(row.c, row.username, row.deviceName);
}
