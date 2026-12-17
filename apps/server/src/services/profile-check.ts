import { resolveSoftDelete, validateProfile } from '@sync-link/core';
import type { DbSchema, ProfileIssue, ProfileTable } from '@sync-link/protocol';
import type { Db } from '../db';
import type { TargetDb } from '../target/target-db';
import { softDeleteSetting } from './soft-delete';
import { filterFor } from './sync';
import { listVariables } from './variables';

/** Issues after which asking the database about a table's filter makes no sense. */
const FILTER_BLOCKERS = new Set(['table_missing', 'unknown_variable', 'variable_in_quotes']);

/**
 * All issues of a profile: the checks of @sync-link/core, and with a database also its opinion
 * of every row filter (syntax, columns) and whether the tables' changes are tracked. Throws
 * HttpError 503 when the database fails meanwhile.
 */
export async function checkProfile(db: Db, target: TargetDb, tables: ProfileTable[], database: DbSchema | null): Promise<ProfileIssue[]> {
  const setting = softDeleteSetting(db);
  const issues = validateProfile({ tables, database, userVariables: listVariables(db).map((v) => v.name), softDelete: setting });
  if (!database) return issues;
  const tracking = await target.run((d) => d.trackingStatus());
  for (const t of tables) {
    if (issues.some((i) => i.table === t.name && i.code === 'table_missing')) continue;
    const tracked = tracking.tables.find((x) => (x.schema ?? '') === (t.schema ?? '') && x.name.toLowerCase() === t.name.toLowerCase());
    if (!tracked) {
      issues.push({ severity: 'warning', code: 'not_tracked', message: `Changes of ${t.name} are not tracked: devices cannot get them`, table: t.name });
    } else if (tracked.state !== 'ok') {
      issues.push({ severity: 'warning', code: 'tracking_broken', message: `Tracking the changes of ${t.name} needs a repair (${tracked.state})`, table: t.name, params: { state: tracked.state } });
    }
  }
  for (const t of tables) {
    if (issues.some((i) => i.table === t.name && i.severity === 'error' && FILTER_BLOCKERS.has(i.code))) continue;
    const dbTable = database.tables.find((d) => (d.schema ?? '') === (t.schema ?? '') && d.name === t.name);
    const softDelete = dbTable && resolveSoftDelete(t, dbTable, setting).softDelete;
    // Checking needs no values: the database only parses and plans it.
    const filter = filterFor({ filter: t.filter.trim(), ...(softDelete && { softDelete }) }, {});
    if (!filter) continue;
    const message = await target.run((d) => d.checkFilter({ schema: t.schema, name: t.name }, filter));
    if (message !== null) {
      issues.push({ severity: 'error', code: 'filter_invalid', message: `The filter does not work: ${message}`, table: t.name, params: { message } });
    }
  }
  return issues;
}
