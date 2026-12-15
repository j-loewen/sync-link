import { z } from 'zod';
import { logicalTypeSchema } from './logical-types';
import { SYNC_DIRECTIONS, type ConflictPolicy } from './profile';

/**
 * The structure of a device's database, as published from a sync profile, and the operations that
 * change it from one published version to another. Sent to devices: it may only grow.
 */

/** A column of a device table. */
export const schemaColumnSchema = z.object({
  /** Name on the device. */
  name: z.string(),
  type: logicalTypeSchema,
  /** The server's database allows NULL in this column. */
  nullable: z.boolean(),
  /** A row inserted on the device must have a value here: the server has none to fill in. */
  required: z.boolean(),
  /** Where changes of this column flow: the table's direction, narrowed by the column's mode. */
  direction: z.enum(SYNC_DIRECTIONS),
});
export type SchemaColumn = z.infer<typeof schemaColumnSchema>;

export const schemaTableSchema = z.object({
  /** Name on the device. */
  name: z.string(),
  direction: z.enum(SYNC_DIRECTIONS),
  /** Device column names, in key order. */
  primaryKey: z.array(z.string()).min(1),
  /**
   * The server's database assigns the key (auto increment): a row inserted on a device gets a
   * temporary key and its final one when it is synchronized.
   */
  serverAssignedKey: z.boolean(),
  columns: z.array(schemaColumnSchema),
});
export type SchemaTable = z.infer<typeof schemaTableSchema>;

/** Everything a device database holds of a profile. */
export const deviceSchemaSchema = z.object({ tables: z.array(schemaTableSchema) });
export type DeviceSchema = z.infer<typeof deviceSchemaSchema>;

/**
 * One change of the device database. Applied in the order given; names are those at that point
 * (after earlier renames). A client that meets an `op` it does not know drops its tables and
 * asks for the whole schema again.
 */
export const schemaOpSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('createTable'), table: schemaTableSchema }),
  z.object({ op: z.literal('dropTable'), table: z.string() }),
  z.object({ op: z.literal('renameTable'), table: z.string(), to: z.string() }),
  /** New table settings (its columns are changed by the column ops). */
  z.object({ op: z.literal('alterTable'), table: z.string(), direction: z.enum(SYNC_DIRECTIONS), serverAssignedKey: z.boolean() }),
  z.object({ op: z.literal('addColumn'), table: z.string(), column: schemaColumnSchema }),
  z.object({ op: z.literal('dropColumn'), table: z.string(), column: z.string() }),
  z.object({ op: z.literal('renameColumn'), table: z.string(), column: z.string(), to: z.string() }),
  /** The column's new definition; its name is unchanged. */
  z.object({ op: z.literal('alterColumn'), table: z.string(), column: schemaColumnSchema }),
]);
export type SchemaOp = z.infer<typeof schemaOpSchema>;

export const schemaDiffSchema = z.object({
  ops: z.array(schemaOpSchema),
  /** Tables (names after the ops) whose rows the device must load again: new tables, new columns, other filters, ... */
  resnapshot: z.array(z.string()),
});
export type SchemaDiff = z.infer<typeof schemaDiffSchema>;

/** Name prefix reserved on devices for the client libraries' own tables (outbox, cursors, ...). */
export const DEVICE_META_PREFIX = '_sl_';

// --- Server side: a published version also knows where each table and column comes from. ---

export interface PublishedColumn extends SchemaColumn {
  /** Column in the server database. */
  source: string;
  /** The column's policy, or else its table's. */
  conflictPolicy: ConflictPolicy;
}

export interface PublishedTable extends Omit<SchemaTable, 'columns'> {
  source: { schema: string | null; name: string };
  columns: PublishedColumn[];
  /** Row filter with {{variables}}; empty = all rows. */
  filter: string;
  /** Server column → value for rows inserted on a device. */
  insertDefaults: Record<string, string>;
  /** The table's policy: for a device's delete of a row the server changed. Missing in versions published before it existed. */
  conflictPolicy?: ConflictPolicy;
}

/** A published version of a profile: frozen, so devices can be moved from one version to the next. */
export interface PublishedSchema {
  tables: PublishedTable[];
}
