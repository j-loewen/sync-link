import type { DbForeignKey, DbSchema, DeviceSchema, ProfileTable, PublishedSchema, PublishedTable, SchemaForeignKey, SchemaTable, SoftDeleteSetting } from '@sync-link/protocol';
import { acceptsFromClient, effectiveDirection } from './modes';
import { resolveSoftDelete } from './soft-delete';
import { isRequiredColumn, serverAssignedKeyColumn } from './validate-profile';

const tableKey = (schema: string | null, name: string) => `${schema ?? ''}.${name}`.toLowerCase();

/**
 * Freezes a profile into what gets published: device names, logical types and the effective
 * direction and policy of every column. The profile must have passed validation without errors
 * against this database; anything it refers to that is missing throws.
 */
export function buildPublishedSchema(tables: ProfileTable[], database: DbSchema, softDeleteSetting: SoftDeleteSetting | null = null): PublishedSchema {
  const synced = new Map(tables.map((t) => [tableKey(t.schema, t.name), t]));
  /** References between synchronized columns, in device names. */
  const foreignKeys = (t: ProfileTable, fks: DbForeignKey[]): SchemaForeignKey[] => {
    const names = new Map(t.columns.map((c) => [c.name, c.clientName]));
    return fks.flatMap((fk) => {
      const ref = synced.get(tableKey(fk.refSchema, fk.refTable));
      if (!ref) return [];
      const refNames = new Map(ref.columns.map((c) => [c.name, c.clientName]));
      const columns = fk.columns.map((c) => names.get(c));
      const refColumns = fk.refColumns.map((c) => refNames.get(c));
      if (columns.some((c) => c === undefined) || refColumns.some((c) => c === undefined)) return [];
      return [{ columns: columns as string[], refTable: ref.clientName, refColumns: refColumns as string[] }];
    });
  };
  return {
    tables: tables.map((t): PublishedTable => {
      const db = database.tables.find((d) => tableKey(d.schema, d.name) === tableKey(t.schema, t.name));
      if (!db) throw new Error(`Table ${t.name} is not in the database`);
      const dbColumns = new Map(db.columns.map((c) => [c.name, c]));
      const deviceName = new Map(t.columns.map((c) => [c.name, c.clientName]));
      const fks = foreignKeys(t, db.foreignKeys);
      const { softDelete } = resolveSoftDelete(t, db, softDeleteSetting);
      return {
        source: { schema: db.schema, name: db.name },
        name: t.clientName,
        direction: t.direction,
        primaryKey: db.primaryKey.map((n) => {
          const name = deviceName.get(n);
          if (name === undefined) throw new Error(`Primary key column ${n} of ${t.name} is not synchronized`);
          return name;
        }),
        serverAssignedKey: serverAssignedKeyColumn(db) !== undefined,
        columns: t.columns.map((c) => {
          const d = dbColumns.get(c.name);
          if (!d?.type) throw new Error(`Column ${c.name} of ${t.name} is missing or has no sync type`);
          const direction = effectiveDirection(t, c);
          return {
            name: c.clientName,
            source: c.name,
            type: d.type,
            nullable: d.nullable,
            // The device must fill it when it inserts: the database will not, and neither will an insert default.
            required: acceptsFromClient(direction) && isRequiredColumn(d) && !(c.name in t.insertDefaults),
            direction,
            conflictPolicy: c.conflictPolicy ?? t.conflictPolicy,
          };
        }),
        filter: t.filter.trim(),
        insertDefaults: t.insertDefaults,
        conflictPolicy: t.conflictPolicy,
        ...(fks.length > 0 && { foreignKeys: fks }),
        ...(softDelete && { softDelete }),
      };
    }),
  };
}

/** A published table as devices get it: without server names, filters and policies. */
export function toDeviceTable(t: PublishedTable): SchemaTable {
  return {
    name: t.name,
    direction: t.direction,
    primaryKey: t.primaryKey,
    serverAssignedKey: t.serverAssignedKey,
    columns: t.columns.map(({ name, type, nullable, required, direction }) => ({ name, type, nullable, required, direction })),
    ...(t.foreignKeys && t.foreignKeys.length > 0 && { foreignKeys: t.foreignKeys }),
  };
}

export const toDeviceSchema = (p: PublishedSchema): DeviceSchema => ({ tables: p.tables.map(toDeviceTable) });
