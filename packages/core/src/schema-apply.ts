import type { DeviceSchema, SchemaForeignKey, SchemaOp, SchemaTable } from '@sync-link/protocol';

/**
 * Applies schema operations to a description of a device database: what a client library does to
 * its real tables, as a pure function. Throws when an operation does not fit the schema (an
 * unknown table, a name taken, ...): a client must then rebuild from the whole schema.
 */
export function applySchemaOps(schema: DeviceSchema, ops: readonly SchemaOp[]): DeviceSchema {
  const tables: SchemaTable[] = schema.tables.map(copy);
  const index = (name: string) => {
    const i = tables.findIndex((t) => t.name === name);
    if (i === -1) throw new Error(`No table ${name}`);
    return i;
  };
  const taken = (name: string, except?: string) => tables.some((t) => t.name.toLowerCase() === name.toLowerCase() && t.name !== except);

  for (const op of ops) {
    switch (op.op) {
      case 'createTable':
        if (taken(op.table.name)) throw new Error(`Table ${op.table.name} exists already`);
        tables.push(copy(op.table));
        break;
      case 'dropTable':
        tables.splice(index(op.table), 1);
        break;
      case 'renameTable':
        if (taken(op.to, op.table)) throw new Error(`Table ${op.to} exists already`);
        tables[index(op.table)]!.name = op.to;
        break;
      case 'alterTable': {
        const t = tables[index(op.table)]!;
        t.direction = op.direction;
        t.serverAssignedKey = op.serverAssignedKey;
        if (op.foreignKeys && op.foreignKeys.length > 0) t.foreignKeys = op.foreignKeys.map(copyForeignKey);
        else if (op.foreignKeys) delete t.foreignKeys;
        break;
      }
      case 'addColumn': {
        const t = tables[index(op.table)]!;
        if (columnTaken(t, op.column.name)) throw new Error(`Column ${op.table}.${op.column.name} exists already`);
        t.columns.push({ ...op.column });
        break;
      }
      case 'dropColumn': {
        const t = tables[index(op.table)]!;
        if (t.primaryKey.includes(op.column)) throw new Error(`Column ${op.table}.${op.column} is part of the primary key`);
        t.columns.splice(columnIndex(t, op.column), 1);
        break;
      }
      case 'renameColumn': {
        const t = tables[index(op.table)]!;
        if (columnTaken(t, op.to, op.column)) throw new Error(`Column ${op.table}.${op.to} exists already`);
        t.columns[columnIndex(t, op.column)]!.name = op.to;
        t.primaryKey = t.primaryKey.map((n) => (n === op.column ? op.to : n));
        break;
      }
      case 'alterColumn': {
        const t = tables[index(op.table)]!;
        t.columns[columnIndex(t, op.column.name)] = { ...op.column };
        break;
      }
      default:
        throw new Error(`Unknown schema operation ${(op as { op: string }).op}`);
    }
  }
  return { tables };
}

const copyForeignKey = (f: SchemaForeignKey): SchemaForeignKey => ({ columns: [...f.columns], refTable: f.refTable, refColumns: [...f.refColumns] });

const copy = (t: SchemaTable): SchemaTable => ({
  ...t,
  primaryKey: [...t.primaryKey],
  columns: t.columns.map((c) => ({ ...c })),
  ...(t.foreignKeys && { foreignKeys: t.foreignKeys.map(copyForeignKey) }),
});

function columnIndex(t: SchemaTable, name: string): number {
  const i = t.columns.findIndex((c) => c.name === name);
  if (i === -1) throw new Error(`No column ${t.name}.${name}`);
  return i;
}

const columnTaken = (t: SchemaTable, name: string, except?: string) => t.columns.some((c) => c.name.toLowerCase() === name.toLowerCase() && c.name !== except);
