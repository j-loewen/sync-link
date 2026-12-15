import { z } from 'zod';

/**
 * Change tracking: sync-link's triggers and `_sl_*` tables in the target database notice every
 * change of a tracked table, also those of other applications.
 */

/**
 * - ok: tracked, triggers in place
 * - triggers_missing: one or more triggers are missing or differ (e.g. the table was rebuilt by a
 *   migration); changes are not (all) noticed until it is repaired
 * - key_changed: the table's primary key is not the one tracked any more
 * - table_missing: the table does not exist any more
 */
export const TRACKING_STATES = ['ok', 'triggers_missing', 'key_changed', 'table_missing'] as const;
export type TrackingState = (typeof TRACKING_STATES)[number];

/** A tracked table as the database adapter reports it. */
export interface TrackedTableInfo {
  schema: string | null;
  name: string;
  state: TrackingState;
  /** The primary key columns as tracked. */
  keyColumns: string[];
  /** Change counter when tracking was (re)installed: changes before it were not recorded. */
  sinceVersion: number;
  installedAt: string;
  /** Time of the last recorded change, null if none yet. */
  lastChangeAt: string | null;
  /** Recorded deletes kept for devices that have not pulled them yet (removed by pruning). */
  deletedRows: number;
}

/** What the adapter finds of sync-link's objects in the target database. */
export interface TrackingInfo {
  /** sync-link's base objects exist (they are created with the first tracked table). */
  installed: boolean;
  /** Random id of this installation: a new one means a different (or newly set up) database. */
  installationId: string | null;
  /** The change counter: every recorded change gets the next number. */
  version: number | null;
  /** Version of sync-link's objects in the database. */
  objectsVersion: number | null;
  /**
   * Recorded deletes up to this version were removed (pruning): a device whose cursor is below it
   * loads its tables again. 0: nothing pruned yet.
   */
  prunedVersion: number;
  /** Readable problem with the base objects (missing counter row, ...), else null. */
  problem: string | null;
  tables: TrackedTableInfo[];
}

/** GET /api/tracking: every table of the database, tracked or not. */
export interface TrackingTableDto {
  schema: string | null;
  name: string;
  state: TrackingState | 'not_tracked';
  hasPrimaryKey: boolean;
  sinceVersion: number | null;
  lastChangeAt: string | null;
  deletedRows: number | null;
  /** Profiles whose draft or latest version has the table. */
  profiles: { id: string; name: string }[];
}

export interface TrackingOverview {
  installed: boolean;
  installationId: string | null;
  version: number | null;
  prunedVersion: number;
  problem: string | null;
  tables: TrackingTableDto[];
}

export const tableRefSchema = z.object({ schema: z.string().max(128).nullable().default(null), name: z.string().min(1).max(128) });
export type TableRefInput = z.input<typeof tableRefSchema>;

/** POST /api/tracking/install: also repairs tables that are tracked already. */
export const installTrackingSchema = z.object({ tables: z.array(tableRefSchema).min(1).max(1000) });

/** POST /api/tracking/uninstall: tables of profiles only with `force`. */
export const uninstallTrackingSchema = z.object({ tables: z.array(tableRefSchema).min(1).max(1000), force: z.boolean().default(false) });

/** POST /api/tracking/remove-all: every `_sl_*` object; with tables of profiles only with `force`. */
export const removeTrackingSchema = z.object({ force: z.boolean().default(false) });
