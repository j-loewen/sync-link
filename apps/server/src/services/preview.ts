import { and, eq } from 'drizzle-orm';
import { availableVariables, parseFilter, resolveSoftDelete, templateValues } from '@sync-link/core';
import type { PreviewResult, PreviewValue, ProfileTable } from '@sync-link/protocol';
import type { Db } from '../db';
import { devices, syncUsers } from '../db/schema';
import { badRequest } from '../lib/errors';
import type { TargetDb } from '../target/target-db';
import { softDeleteSetting } from './soft-delete';
import { filterFor } from './sync';
import { listVariables } from './variables';

/**
 * The rows of a table (as edited, saved or not) that a user's device would get: the filter run
 * with the user's variable values, bound as parameters exactly as the sync will do it, without rows
 * marked as deleted.
 */
export async function previewTable(
  db: Db,
  target: TargetDb,
  { table, userId, deviceId, limit }: { table: ProfileTable; userId: string; deviceId: string | null; limit: number },
): Promise<PreviewResult> {
  const user = db.select().from(syncUsers).where(eq(syncUsers.id, userId)).get();
  if (!user) throw badRequest('No such user', 'user_not_found');
  const device = deviceId ? db.select().from(devices).where(and(eq(devices.id, deviceId), eq(devices.userId, userId))).get() : undefined;
  if (deviceId && !device) throw badRequest('No such device', 'device_not_found');

  const filter = parseFilter(table.filter);
  if (filter.quoted.length > 0) throw badRequest(`{{${filter.quoted[0]}}} is inside quotes`, 'variable_in_quotes');
  const known = new Set(availableVariables(listVariables(db).map((v) => v.name)));
  const unknown = filter.variables.find((v) => !known.has(v));
  if (unknown) throw badRequest(`The filter uses {{${unknown}}}, which does not exist`, 'unknown_variable');
  if (filter.variables.includes('device.id') && !device) throw badRequest('The filter uses {{device.id}}: choose a device', 'device_required');

  const database = await target.schema();
  const dbTable = database.tables.find((d) => d.schema === table.schema && d.name === table.name);
  if (!dbTable) throw badRequest(`Table ${table.name} does not exist in the database`, 'table_missing');
  const columns = table.columns.filter((c) => dbTable.columns.some((d) => d.name === c.name));
  if (columns.length === 0) throw badRequest('No column of the table is selected', 'no_columns');

  const values = templateValues({
    user: { id: user.id, username: user.username, displayName: user.displayName, variables: user.variables },
    device: device ? { id: device.clientId } : null,
  });
  const { softDelete } = resolveSoftDelete(table, dbTable, softDeleteSetting(db));
  const result = await target.run((d) =>
    d.previewRows({
      table: { schema: table.schema, name: table.name },
      columns: columns.map((c) => c.name),
      orderBy: dbTable.primaryKey,
      filter: filterFor({ filter: table.filter.trim(), ...(softDelete && { softDelete }) }, values),
      limit,
    }),
  );
  return {
    columns: columns.map((c) => ({ name: c.name, clientName: c.clientName })),
    rows: result.rows.map((row) => row.map(previewValue)),
    matching: result.matching,
    total: result.total,
    variables: [...new Set(filter.variables)].map((name) => ({ name, value: values[name] ?? null })),
  };
}

/** Driver values as JSON; binary values only by their size. */
function previewValue(v: unknown): PreviewValue {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (v instanceof Uint8Array) return { bytes: v.byteLength };
  if (v instanceof Date) return v.toISOString();
  return String(v);
}
