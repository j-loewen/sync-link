import { z } from 'zod';
import { schemaRefSchema, type WireRow } from './sync-data';

/**
 * Device protocol: sending changes (sync port, POST /sync/v1/push). See docs/protocol.md
 * ("Sending changes"): when to push, what to store, and how results are applied.
 */

const wireValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const wireRowSchema = z.record(z.string(), wireValueSchema);
/** When the change was made on the device (its clock; the server corrects it with `clientTime`). */
const changedAtSchema = z.iso.datetime({ offset: true, local: false });

export const pushChangeSchema = z.discriminatedUnion('op', [
  /** A new row: every column the device has (the key included). */
  z.object({ op: z.literal('insert'), table: z.string().min(1), row: wireRowSchema, changedAt: changedAtSchema }),
  /**
   * Changed columns of a row. `base`: for each changed column, its value as the device last got
   * it from the server (before its first unsent change); it tells a change from a conflict.
   */
  z.object({
    op: z.literal('update'),
    table: z.string().min(1),
    key: wireRowSchema,
    values: wireRowSchema,
    base: wireRowSchema.default({}),
    changedAt: changedAtSchema,
  }),
  /** `base`: the row's values as the device last got them, to notice changes made meanwhile on the server. */
  z.object({ op: z.literal('delete'), table: z.string().min(1), key: wireRowSchema, base: wireRowSchema.default({}), changedAt: changedAtSchema }),
]);
export type PushChange = z.input<typeof pushChangeSchema>;

export const MAX_PUSH_CHANGES = 1000;

/** POST /sync/v1/push */
export const pushSchema = z.object({
  /** From the handshake. */
  token: z.string().min(1),
  /** Chosen by the device; sent again unchanged when the batch is retried. */
  batchId: z.string().min(1).max(100),
  /** The schema version the changes were made on (names of tables and columns are of that version). */
  schema: schemaRefSchema,
  /** The device's clock when sending; corrects `changedAt` for "last change wins". */
  clientTime: changedAtSchema,
  changes: z.array(pushChangeSchema).min(1).max(MAX_PUSH_CHANGES),
});
export type PushInput = z.input<typeof pushSchema>;

export const PUSH_STATUSES = ['applied', 'conflict', 'rejected'] as const;
export type PushStatus = (typeof PUSH_STATUSES)[number];

export const PUSH_REJECT_REASONS = [
  /** The row is not (or would not be) in the device's rows (filter). */
  'outside_filter',
  /** The table does not take changes from devices. */
  'not_writable',
  /** The row was deleted on the server; the server's delete wins. */
  'row_deleted',
  /** A value does not fit its column's type. */
  'invalid_value',
  /** A key column was changed (delete the row and insert it instead). */
  'key_change',
  /** No such table in the schema version named. */
  'unknown_table',
  /** The database refused it (constraint, foreign key, another application's trigger, ...): see `message`. */
  'db_error',
] as const;
export type PushRejectReason = (typeof PUSH_REJECT_REASONS)[number];

export interface PushConflict {
  /** Device column name; null: a delete of a row the server changed meanwhile. */
  column: string | null;
  /** Whose value the row has now; `manual`: the server's, until the admin decides. */
  winner: 'server' | 'device' | 'manual';
}

export interface PushChangeResult {
  status: PushStatus;
  reason?: PushRejectReason;
  message?: string;
  /** The row's key on the server, when it is not the one sent (server-assigned key of an insert). */
  key?: WireRow;
  conflicts?: PushConflict[];
  /** Columns the device may not change; their values were not used. */
  ignored?: string[];
  /**
   * For tables the device gets rows of: the row as the device must hold it now (store it, under
   * `key` if given); null: the device must not hold it (deleted, or not in its rows).
   * Columns as in the schema version of the push.
   */
  row?: WireRow | null;
}

export interface PushResult {
  /** One per change, in order. */
  results: PushChangeResult[];
  /** The batch had been applied before (a retry): the results are those of then, rows are current. */
  replayed: boolean;
}
