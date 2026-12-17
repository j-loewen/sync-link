import type { LogicalType, PublishedColumn, PublishedSchema, PublishedTable, SchemaColumn, SchemaDiff, SchemaOp } from '@sync-link/protocol';
import { toDeviceTable } from './publish';

/** Names for the middle step of renames that swap names. Device names never start with _sl_. */
const TEMP = '_sl_tmp_';

/**
 * The operations that turn a device database of version `from` (null: empty) into `to`, and the
 * tables whose rows the device must load again.
 *
 * Tables and columns are matched by where they come from on the server, not by their device names:
 * a new device name is a rename, and the data stays. Order: dropped tables, renamed tables, then per
 * table dropped, renamed, changed and added columns and its settings, then new tables. A table
 * whose primary key changed is dropped and created again.
 */
export function diffSchemas(from: PublishedSchema | null, to: PublishedSchema): SchemaDiff {
  const before = new Map((from?.tables ?? []).map((t) => [sourceKey(t), t]));
  const after = new Map(to.tables.map((t) => [sourceKey(t), t]));
  const ops: SchemaOp[] = [];
  const reload = new Set<string>();

  const kept: [PublishedTable, PublishedTable][] = [];
  for (const a of from?.tables ?? []) {
    const b = after.get(sourceKey(a));
    if (b && sameKey(a, b)) kept.push([a, b]);
    else ops.push({ op: 'dropTable', table: a.name });
  }
  ops.push(...renames(kept.map(([a, b]) => [a.name, b.name]), (table, name) => ({ op: 'renameTable', table, to: name })));
  for (const [a, b] of kept) {
    const changed = diffTable(a, b);
    ops.push(...changed.ops);
    if (changed.reload) reload.add(b.name);
  }
  for (const b of to.tables) {
    const a = before.get(sourceKey(b));
    if (a && sameKey(a, b)) continue;
    ops.push({ op: 'createTable', table: toDeviceTable(b) });
    reload.add(b.name);
  }
  return { ops, resnapshot: to.tables.map((t) => t.name).filter((n) => reload.has(n)) };
}

function diffTable(a: PublishedTable, b: PublishedTable): { ops: SchemaOp[]; reload: boolean } {
  const table = b.name;
  const ops: SchemaOp[] = [];
  // Other rows (filter, rows marked as deleted) or rows that now come from the server (direction): load them again.
  let reload = a.filter !== b.filter || a.direction !== b.direction || marksDeleted(a) !== marksDeleted(b);

  const before = new Map(a.columns.map((c) => [c.source, c]));
  const after = new Set(b.columns.map((c) => c.source));
  for (const c of a.columns) if (!after.has(c.source)) ops.push({ op: 'dropColumn', table, column: c.name });

  const kept = b.columns.flatMap((c) => {
    const old = before.get(c.source);
    return old ? [[old, c] as const] : [];
  });
  ops.push(...renames(kept.map(([o, n]) => [o.name, n.name]), (column, name) => ({ op: 'renameColumn', table, column, to: name })));
  for (const [o, n] of kept) {
    if (!sameColumn(o, n)) ops.push({ op: 'alterColumn', table, column: deviceColumn(n) });
    // Values look different (type) or now come from the server (direction).
    if (!sameType(o.type, n.type) || o.direction !== n.direction) reload = true;
  }
  for (const c of b.columns) {
    if (before.has(c.source)) continue;
    ops.push({ op: 'addColumn', table, column: deviceColumn(c) });
    reload = true;
  }
  // References name tables and columns as the device calls them: renames change them too.
  if (a.direction !== b.direction || a.serverAssignedKey !== b.serverAssignedKey || references(a) !== references(b)) {
    ops.push({ op: 'alterTable', table, direction: b.direction, serverAssignedKey: b.serverAssignedKey, foreignKeys: b.foreignKeys ?? [] });
  }
  return { ops, reload };
}

/**
 * Renames [current, new] names. When a new name is still taken by one of them (a swap, a chain, or a
 * change of case only), everything goes through temporary names first.
 */
function renames(pairs: [string, string][], make: (name: string, to: string) => SchemaOp): SchemaOp[] {
  const moves = pairs.filter(([a, b]) => a !== b);
  const current = new Set(pairs.map(([a]) => a.toLowerCase()));
  if (moves.every(([, b]) => !current.has(b.toLowerCase()))) return moves.map(([a, b]) => make(a, b));
  return [...moves.map(([a], i) => make(a, `${TEMP}${i}`)), ...moves.map(([, b], i) => make(`${TEMP}${i}`, b))];
}

/** The rows that count as deleted. */
const marksDeleted = (t: PublishedTable) => JSON.stringify(t.softDelete ? [t.softDelete.column, t.softDelete.value] : null);

const references = (t: PublishedTable) => JSON.stringify(t.foreignKeys ?? []);

const sourceKey = (t: PublishedTable) => `${t.source.schema ?? ''}.${t.source.name}`.toLowerCase();

/** The primary key consists of the same server columns. */
function sameKey(a: PublishedTable, b: PublishedTable): boolean {
  const sources = (t: PublishedTable) => t.primaryKey.map((n) => t.columns.find((c) => c.name === n)?.source ?? n).join('\0');
  return sources(a) === sources(b);
}

const deviceColumn = ({ name, type, nullable, required, direction }: PublishedColumn): SchemaColumn => ({ name, type, nullable, required, direction });

const sameColumn = (a: PublishedColumn, b: PublishedColumn) =>
  sameType(a.type, b.type) && a.nullable === b.nullable && a.required === b.required && a.direction === b.direction;

function sameType(a: LogicalType, b: LogicalType): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'string' && b.kind === 'string') return a.maxLength === b.maxLength;
  if (a.kind === 'decimal' && b.kind === 'decimal') return a.precision === b.precision && a.scale === b.scale;
  return true;
}
