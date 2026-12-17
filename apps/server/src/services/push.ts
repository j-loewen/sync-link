import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { acceptsFromClient, asSingleVariable, checkWire, decideConflict, mergeColumn, sameWire, sendsToClient, toWire } from '@sync-link/core';
import { DialectError, type CurrentRow, type RowKey, type SqlFilter, type TableRef, type TypedValue, type WriteSession } from '@sync-link/dialects';
import type {
  DbSchema,
  PublishedColumn,
  PublishedTable,
  PushChangeResult,
  PushConflict,
  PushRejectReason,
  PushResult,
  pushSchema,
  VariableValue,
  WireRow,
  WireValue,
} from '@sync-link/protocol';
import type { z } from 'zod';
import type { Db } from '../db';
import { conflicts, profileVersions, type TypedWireValue } from '../db/schema';
import type { TargetDb } from '../target/target-db';
import type { AuthenticatedDevice } from './devices';
import { checkToken, filterFor, read, syncContext, type SyncContext } from './sync';

/**
 * Changes from devices (docs/protocol.md, "Sending changes"). A batch is applied in one
 * transaction of the target database, each change on its own (a refused change does not stop the
 * others); the batch's result is stored in the same transaction, so a retried batch is applied
 * once only. Each change is merged column by column with what the server has: a column only the
 * device changed takes its value; a column both changed is a conflict for the column's policy.
 *
 * Names: the device names tables and columns as in the schema version it made the changes on
 * (it pushes before it applies the handshake's ops). Only the names come from that version:
 * what the device may change, the filter and the policies are those of the latest version, by
 * server table and column.
 */

type PushInput = z.output<typeof pushSchema>;
type Change = PushInput['changes'][number];

/** A change's outcome as stored with the batch: the result without the row, and where the row is. */
interface Outcome extends Omit<PushChangeResult, 'row'> {
  /** The row on the server (server key columns, wire values), to report it to the device; null: none. */
  at: { table: string; key: TypedWireValue[] } | null;
  /** Conflicts for the admin, queued once the batch is committed. */
  manual?: ManualConflict[];
}

interface ManualConflict {
  kind: 'update' | 'delete';
  /** For `delete` with soft delete: the column that marks the row, `device` the value; else null. */
  column: { name: string; type: TypedWireValue['type'] } | null;
  base: WireValue;
  server: WireValue;
  device: WireValue;
}

/** A pushed table: its names as the device used them, matched to the latest version by server table. */
interface Target {
  /** In the version the device pushed for. */
  pushed: PublishedTable;
  /** In the latest version; undefined when the table is not in it any more. */
  current: PublishedTable | undefined;
  source: TableRef;
  /** Device column name (pushed version) → the column in the latest version. */
  columns: Map<string, PublishedColumn>;
  /** Key columns in the latest version, with their device names in the pushed version. */
  key: { name: string; column: PublishedColumn }[] | null;
  filter: SqlFilter | null;
}

class Rejected extends Error {
  constructor(
    readonly reason: PushRejectReason,
    message: string,
  ) {
    super(message);
  }
}

const sameName = (a: string | null, b: string | null) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase();

export async function push(db: Db, target: TargetDb, auth: AuthenticatedDevice, input: PushInput): Promise<PushResult> {
  const ctx = await syncContext(db, target, auth);
  checkToken(ctx, input.token);
  const pushedVersion = db
    .select()
    .from(profileVersions)
    .where(and(eq(profileVersions.profileId, input.schema.profileId), eq(profileVersions.version, input.schema.version)))
    .get();
  const targets = new Map((pushedVersion?.schema.tables ?? []).map((t) => [t.name, describe(t, ctx)]));
  const database = ctx.version ? await target.schema() : { tables: [] };
  // The device's clock may be off: its times are moved by the difference to the server's.
  const offset = Date.now() - Date.parse(input.clientTime);
  const device = auth.device.id;

  const { outcomes, rows, replayed } = await read(target, (d) =>
    d.session(device, async (s) => {
      const stored = await s.batchResult(device, input.batchId);
      let outcomes: Outcome[];
      if (stored) {
        outcomes = JSON.parse(stored) as Outcome[];
      } else {
        const apply = new Applier(s, device, ctx.values, database, offset);
        outcomes = [];
        for (const change of input.changes) outcomes.push(await apply.change(change, targets.get(change.table)));
        await s.saveBatchResult(device, input.batchId, JSON.stringify(outcomes));
      }
      const rows: (WireRow | null | undefined)[] = [];
      for (const o of outcomes) rows.push(o.at ? await currentRow(s, targets.get(o.at.table), o.at.key) : undefined);
      return { outcomes, rows, replayed: stored !== null };
    }),
  );

  queueConflicts(db, auth, input.batchId, outcomes, targets);
  return {
    replayed,
    results: outcomes.map(({ at: _at, manual: _manual, ...result }, i) => {
      const row = rows[i];
      return row === undefined ? result : { ...result, row };
    }),
  };
}

function describe(pushed: PublishedTable, ctx: SyncContext): Target {
  const current = ctx.version?.schema.tables.find((t) => sameName(t.source.schema, pushed.source.schema) && sameName(t.source.name, pushed.source.name));
  const columns = new Map<string, PublishedColumn>();
  for (const c of pushed.columns) {
    const now = current?.columns.find((n) => n.source === c.source);
    if (now) columns.set(c.name, now);
  }
  let key: Target['key'] = null;
  if (current) {
    const parts = current.primaryKey.map((k) => {
      const column = current.columns.find((c) => c.name === k)!;
      const name = pushed.columns.find((c) => c.source === column.source)?.name;
      return name === undefined ? null : { name, column };
    });
    if (parts.every((p) => p !== null)) key = parts as { name: string; column: PublishedColumn }[];
  }
  return { pushed, current, source: current?.source ?? pushed.source, columns, key, filter: current ? filterFor(current, ctx.values) : null };
}

/** The row as the device must hold it now, in the pushed version's names; undefined: the device gets no rows of the table. */
async function currentRow(s: WriteSession, t: Target | undefined, key: TypedWireValue[]): Promise<WireRow | null | undefined> {
  if (!t?.current || !sendsToClient(t.current.direction)) return undefined;
  const isKey = new Set(t.current.primaryKey);
  const sent = [...t.columns.entries()].filter(([, c]) => isKey.has(c.name) || sendsToClient(c.direction));
  const row = await s.readRow(t.source, key, sent.map(([, c]) => c.source));
  if (!row || !(await s.matches(t.source, row.key, t.filter))) return null;
  const out: WireRow = {};
  sent.forEach(([name, c], i) => (out[name] = toWire(c.type, row.values[i])));
  return out;
}

/** Applies the changes of one batch, in order. */
class Applier {
  constructor(
    private readonly s: WriteSession,
    private readonly device: string,
    private readonly values: Record<string, VariableValue>,
    private readonly database: DbSchema,
    private readonly offset: number,
  ) {}

  async change(change: Change, t: Target | undefined): Promise<Outcome> {
    let at: Outcome['at'] = null;
    try {
      if (!t) throw new Rejected('unknown_table', `No table ${change.table} in the schema version of the push`);
      if (!t.current || !t.key) throw new Rejected('not_writable', `Table ${change.table} is not synchronized any more`);
      const sentKey = change.op === 'insert' ? change.row : change.key;
      const key = await this.key(t, sentKey);
      at = { table: change.table, key };
      if (!acceptsFromClient(t.current.direction)) throw new Rejected('not_writable', `Table ${change.table} does not take changes from devices`);
      const time = new Date(Date.parse(change.changedAt) + this.offset).toISOString();
      if (change.op === 'insert') return await this.insert(t, change.row, key, time);
      if (change.op === 'update') return await this.update(t, change.values, change.base, key, time);
      return await this.delete(t, change.base, key, time);
    } catch (err) {
      if (err instanceof Rejected) return { status: 'rejected', reason: err.reason, message: err.message, at };
      if (err instanceof DialectError && err.code === 'write_failed') return { status: 'rejected', reason: 'db_error', message: err.message, at };
      throw err;
    }
  }

  /** Whether the row is marked as deleted (soft delete): for devices it does not exist. */
  private async marked(t: Target, key: RowKey): Promise<boolean> {
    const { softDelete } = t.current!;
    return softDelete !== undefined && !(await this.s.matches(t.source, key, filterFor({ filter: '', softDelete }, {})));
  }

  /** The row with a key; null when there is none, or it is marked as deleted. */
  private async find(t: Target, key: TypedWireValue[], columns: string[]): Promise<CurrentRow | null> {
    const row = await this.s.readRow(t.source, key, columns);
    return row && !(await this.marked(t, row.key)) ? row : null;
  }

  /** The row's key (server columns), temporary keys replaced by those the server gave them. */
  private async key(t: Target, sent: WireRow): Promise<TypedWireValue[]> {
    const key: TypedWireValue[] = [];
    for (const { name, column } of t.key!) {
      if (!(name in sent)) throw new Rejected('invalid_value', `The key column ${name} is missing`);
      const value = sent[name]!;
      const error = value === null ? 'a key cannot be empty' : checkWire(column.type, value);
      if (error) throw new Rejected('invalid_value', `${name}: ${error}`);
      key.push({ column: column.source, type: column.type, value: await this.mapped(t.source, value) });
    }
    return key;
  }

  /**
   * A device's temporary key (a negative number it gave a row it inserted into a table whose key
   * the database assigns) → the key the database gave the row, once it is known.
   */
  private async mapped(table: TableRef, value: WireValue): Promise<WireValue> {
    if (typeof value !== 'number' || value >= 0) return value;
    const key = await this.s.mappedKey(this.device, table, String(value));
    return key === null ? value : (JSON.parse(key) as WireValue);
  }

  /** The device's values that it may set, checked; references to temporary keys replaced. */
  private async accepted(t: Target, values: WireRow, skip: Set<string>): Promise<{ set: { name: string; column: PublishedColumn; value: WireValue }[]; ignored: string[] }> {
    const set: { name: string; column: PublishedColumn; value: WireValue }[] = [];
    const ignored: string[] = [];
    const dbTable = this.database.tables.find((d) => sameName(d.schema, t.source.schema) && sameName(d.name, t.source.name));
    for (const [name, value] of Object.entries(values)) {
      if (skip.has(name)) continue;
      const column = t.columns.get(name);
      if (!column || !acceptsFromClient(column.direction)) {
        ignored.push(name);
        continue;
      }
      if (value === null && !column.nullable) throw new Rejected('invalid_value', `${name} cannot be empty`);
      const error = checkWire(column.type, value);
      if (error) throw new Rejected('invalid_value', `${name}: ${error}`);
      const fk = dbTable?.foreignKeys.find((f) => f.columns.length === 1 && f.columns[0] === column.source);
      set.push({ name, column, value: fk ? await this.mapped({ schema: fk.refSchema, name: fk.refTable }, value) : value });
    }
    return { set, ignored };
  }

  private async insert(t: Target, row: WireRow, key: TypedWireValue[], time: string): Promise<Outcome> {
    const current = t.current!;
    const keyNames = new Set(t.key!.map((k) => k.name));
    const temporary = current.serverAssignedKey && typeof key[0]!.value === 'number' && key[0]!.value < 0;
    let deleted: CurrentRow | null = null;
    if (!temporary) {
      const existing = await this.s.readRow(t.source, key, []);
      if (existing && (await this.marked(t, existing.key))) deleted = existing;
      // The key exists already (inserted on the server or by another device): merged like an
      // update that does not know what it started from.
      else if (existing) return this.update(t, Object.fromEntries(Object.entries(row).filter(([n]) => !keyNames.has(n))), {}, key, time);
    }
    const { set, ignored } = await this.accepted(t, row, keyNames);
    const values: TypedValue[] = set.map(({ column, value }) => ({ column: column.source, type: column.type, value }));
    if (!temporary && !deleted) values.unshift(...key);
    for (const [column, template] of Object.entries(current.insertDefaults)) {
      if (values.some((v) => v.column === column)) continue;
      const dbColumn = this.database.tables.find((d) => sameName(d.name, t.source.name))?.columns.find((c) => c.name === column);
      values.push({ column, type: dbColumn?.type ?? { kind: 'text' }, value: this.template(template) });
    }

    const mark = deleted ? current.softDelete : undefined;
    if (mark && !values.some((v) => v.column === mark.column)) {
      if (mark.live === undefined) throw new Rejected('db_error', `A deleted row still has this key, and the value of ${mark.column} for rows that are not deleted is not known`);
      values.push({ column: mark.column, type: mark.type, value: mark.live });
    }

    const keyColumns = t.key!.map((k) => k.column.source);
    const rowKey = await this.s.change(async () => {
      // A row marked as deleted still has the key: it becomes the new row.
      if (deleted) await this.s.update(t.source, deleted.key, values);
      const inserted = deleted ? deleted.key : await this.s.insert(t.source, values, keyColumns);
      if (!(await this.s.matches(t.source, inserted, t.filter))) throw new Rejected('outside_filter', 'The new row is not one of the device\'s rows (filter)');
      return inserted;
    });
    const finalKey = key.map((k, i) => ({ ...k, value: toWire(k.type, rowKey.values[i]) }));
    const outcome: Outcome = { status: 'applied', at: { table: t.pushed.name, key: finalKey }, ...(ignored.length > 0 && { ignored }) };
    if (temporary) {
      await this.s.saveMappedKey(this.device, t.source, String(key[0]!.value), JSON.stringify(finalKey[0]!.value));
      outcome.key = { [t.key![0]!.name]: finalKey[0]!.value };
    }
    return outcome;
  }

  private async update(t: Target, values: WireRow, base: WireRow, key: TypedWireValue[], time: string): Promise<Outcome> {
    const keyNames = new Set(t.key!.map((k) => k.name));
    for (const name of Object.keys(values)) {
      if (!keyNames.has(name)) continue;
      const k = t.key!.find((p) => p.name === name)!;
      const sent = key.find((v) => v.column === k.column.source)!;
      if (!sameWire(k.column.type, values[name]!, sent.value)) throw new Rejected('key_change', `${name} is part of the key: delete the row and insert it instead`);
    }
    const { set, ignored } = await this.accepted(t, values, keyNames);
    const row = await this.find(t, key, set.map((v) => v.column.source));
    if (!row) throw new Rejected('row_deleted', 'The row was deleted on the server');
    if (!(await this.s.matches(t.source, row.key, t.filter))) throw new Rejected('outside_filter', 'The row is not one of the device\'s rows (filter)');

    const changes: TypedValue[] = [];
    const found: PushConflict[] = [];
    const manual: ManualConflict[] = [];
    set.forEach(({ name, column, value }, i) => {
      const server = toWire(column.type, row.values[i]);
      // Columns only devices change (clientToServer) take the device's value: there is nothing to merge.
      const merge = column.direction === 'clientToServer' ? 'apply' : mergeColumn(column.type, name in base ? base[name] : undefined, server, value);
      if (merge === 'same') return;
      if (merge === 'apply') {
        changes.push({ column: column.source, type: column.type, value });
        return;
      }
      const winner = decideConflict(column.conflictPolicy, time, row.changedAt);
      found.push({ column: name, winner });
      if (winner === 'device') changes.push({ column: column.source, type: column.type, value });
      if (winner === 'manual') {
        manual.push({ kind: 'update', column: { name: column.source, type: column.type }, base: name in base ? base[name]! : null, server, device: value });
      }
    });
    await this.s.change(() => this.s.update(t.source, row.key, changes));
    return {
      status: found.length > 0 ? 'conflict' : 'applied',
      at: { table: t.pushed.name, key },
      ...(found.length > 0 && { conflicts: found }),
      ...(ignored.length > 0 && { ignored }),
      ...(manual.length > 0 && { manual }),
    };
  }

  private async delete(t: Target, base: WireRow, key: TypedWireValue[], time: string): Promise<Outcome> {
    const compared = Object.keys(base).flatMap((name) => {
      const column = t.columns.get(name);
      return column && sendsToClient(column.direction) ? [{ name, column }] : [];
    });
    const row = await this.find(t, key, compared.map((c) => c.column.source));
    const at = { table: t.pushed.name, key };
    if (!row) return { status: 'applied', at };
    if (!(await this.s.matches(t.source, row.key, t.filter))) throw new Rejected('outside_filter', 'The row is not one of the device\'s rows (filter)');
    const { softDelete } = t.current!;
    const remove = () =>
      this.s.change(() =>
        softDelete ? this.s.update(t.source, row.key, [{ column: softDelete.column, type: softDelete.type, value: softDelete.value }]) : this.s.delete(t.source, row.key),
      );
    const changed = compared.some(({ name, column }, i) => !sameWire(column.type, base[name]!, toWire(column.type, row.values[i])));
    if (changed) {
      const winner = decideConflict(t.current!.conflictPolicy ?? 'serverWins', time, row.changedAt);
      if (winner !== 'device') {
        return {
          status: 'conflict',
          at,
          conflicts: [{ column: null, winner }],
          ...(winner === 'manual' && { manual: [{ kind: 'delete' as const, column: softDelete ? { name: softDelete.column, type: softDelete.type } : null, base: null, server: null, device: softDelete?.value ?? null }] }),
        };
      }
      await remove();
      return { status: 'conflict', at, conflicts: [{ column: null, winner }] };
    }
    await remove();
    return { status: 'applied', at };
  }

  /** An insert default: a single variable gives its value; text with variables gives text. */
  private template(text: string): WireValue {
    const single = asSingleVariable(text);
    if (single) return this.values[single] ?? null;
    return text.replace(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*\.[a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g, (_, name: string) => String(this.values[name] ?? ''));
  }
}

/** Puts the batch's manual conflicts in the admin's queue; a retried batch adds none twice. */
function queueConflicts(db: Db, auth: AuthenticatedDevice, batchId: string, outcomes: Outcome[], targets: Map<string, Target>) {
  db.transaction((tx) => {
    outcomes.forEach((o, i) => {
      for (const m of o.manual ?? []) {
        const t = o.at ? targets.get(o.at.table) : undefined;
        if (!t || !o.at) continue;
        tx.insert(conflicts)
          .values({
            id: randomUUID(),
            origin: `${auth.device.id}/${batchId}/${i}/${m.column?.name ?? ''}`,
            deviceId: auth.device.id,
            userId: auth.user.id,
            kind: m.kind,
            tableSchema: t.source.schema,
            tableName: t.source.name,
            deviceTable: t.current?.name ?? t.pushed.name,
            key: o.at.key,
            column: m.column,
            baseValue: m.base,
            serverValue: m.server,
            deviceValue: m.device,
          })
          .onConflictDoNothing({ target: conflicts.origin })
          .run();
      }
    });
  });
}

