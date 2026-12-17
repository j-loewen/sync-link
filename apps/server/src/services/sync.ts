import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { dependsOnMoreThanRow, diffSchemas, parseFilter, sendsToClient, templateValues, toWire } from '@sync-link/core';
import type { ChangeQuery, Dialect, SqlFilter, SqlValue } from '@sync-link/dialects';
import type { z } from 'zod';
import {
  PROTOCOL_VERSION,
  type checkRowsSchema,
  type handshakeSchema,
  type keysSchema,
  type pullSchema,
  type snapshotSchema,
  type CheckRowsResult,
  type HandshakeResult,
  type KeysPage,
  type KeysResult,
  type PublishedColumn,
  type PublishedSoftDelete,
  type PublishedTable,
  type PullResult,
  type SchemaOp,
  type SnapshotResult,
  type TrackedTableInfo,
  type TrackingInfo,
  type VariableValue,
  type WireChange,
  type WireRow,
  type WireValue,
} from '@sync-link/protocol';
import type { Db } from '../db';
import { devices, profiles, profileVersions, type ProfileVersionRow } from '../db/schema';
import { badRequest, conflict, HttpError } from '../lib/errors';
import type { TargetDb } from '../target/target-db';
import type { AuthenticatedDevice } from './devices';
import { latestVersion } from './profiles';

/**
 * Getting data to devices (docs/protocol.md): the handshake moves a device to the latest version
 * of its user's profile and says which tables it must load again; /snapshot pages through a
 * table; /pull sends recorded changes after the device's cursor.
 *
 * Nothing about a device's progress is kept on the server: the device sends its state with every
 * handshake, and every answer is computed from that and the current state of profile, user and
 * database. What decides that a table must be loaded again is its hash: anything that changes
 * which rows or values a device holds changes it.
 *
 * Pulls only tell of rows that changed. Where the filter depends on more than the row (other tables,
 * the time), the device checks its rows after pulling: /check compares the state of its rows with
 * the state of the rows it must hold, /keys lists them when they differ.
 */

/** A table the device gets data for (direction serverToClient or twoWay). */
interface PulledTable {
  table: PublishedTable;
  /** Sent columns: the key and every column that goes to the device, in table order. */
  columns: PublishedColumn[];
  /** Index of each key column in `columns`, in key order. */
  keyIndexes: number[];
  filter: SqlFilter | null;
  /** Rows may start or stop matching without changing: the device checks them after pulling. */
  verify: boolean;
  tracked: TrackedTableInfo | undefined;
  hash: string;
}

export interface SyncContext {
  auth: AuthenticatedDevice;
  /** Values of the template variables for this user and device. */
  values: Record<string, VariableValue>;
  /** Latest version of the user's profile; null: nothing to synchronize. */
  version: ProfileVersionRow | null;
  profileName: string;
  /** Null when there is no profile (the database is not needed then). */
  tracking: TrackingInfo | null;
  pulled: PulledTable[];
  token: string;
}

/**
 * Reads for a device. A published table or filter that no longer fits the database is the
 * server's problem, not the device's request: 503, so the device tries again later.
 */
export async function read<T>(target: TargetDb, fn: (dialect: Dialect) => Promise<T>): Promise<T> {
  try {
    return await target.run(fn);
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 400) {
      throw new HttpError(503, 'profile_broken', `The published profile does not fit the database: ${err.message}`);
    }
    throw err;
  }
}

const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url');

const sameName = (a: string | null, b: string | null) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase();

/** What the device gets now: profile version, tables, filters with the user's values, tracking. */
export async function syncContext(db: Db, target: TargetDb, auth: AuthenticatedDevice): Promise<SyncContext> {
  const { device, user } = auth;
  const version = user.profileId ? (latestVersion(db, user.profileId) ?? null) : null;
  const values = templateValues({
    user: { id: user.id, username: user.username, displayName: user.displayName, variables: user.variables },
    device: { id: device.clientId },
  });
  if (!version) return { auth, values, version: null, profileName: '', tracking: null, pulled: [], token: sha256(['none', device.id]) };

  const profileName = db.select({ name: profiles.name }).from(profiles).where(eq(profiles.id, version.profileId)).get()?.name ?? '';
  const tracking = await read(target, (d) => d.trackingStatus());

  const pulled = version.schema.tables
    .filter((t) => sendsToClient(t.direction))
    .map((table): PulledTable => {
      const columns = table.columns.filter((c) => table.primaryKey.includes(c.name) || sendsToClient(c.direction));
      const keyIndexes = table.primaryKey.map((k) => columns.findIndex((c) => c.name === k));
      const filter = filterFor(table, values);
      const tracked = tracking.tables.find((t) => sameName(t.schema, table.source.schema) && sameName(t.name, table.source.name));
      const hash = sha256({
        source: table.source,
        columns: columns.map((c) => c.source),
        filter: table.filter,
        // Left out without soft delete (undefined): the hashes of such tables stay as they were.
        softDelete: table.softDelete && [table.softDelete.column, table.softDelete.value],
        values: filter?.params ?? [],
        since: tracked?.sinceVersion ?? null,
        installation: tracking.installationId,
      });
      return { table, columns, keyIndexes, filter, verify: dependsOnMoreThanRow(table.filter), tracked, hash };
    });

  const token = sha256([device.id, version.profileId, version.version, tracking.installationId, pulled.map((p) => [p.table.name, p.hash])]);
  return { auth, values, version, profileName, tracking, pulled, token };
}

/** The rows a device gets: the table's row filter with the variables' values bound, without rows marked as deleted; null: every row. */
export function filterFor({ filter, softDelete }: Pick<PublishedTable, 'filter' | 'softDelete'>, values: Record<string, VariableValue>): SqlFilter | null {
  if (filter === '' && !softDelete) return null;
  const parsed = filter === '' ? EVERY_ROW : parseFilter(filter);
  return { sql: parsed.sql, params: parsed.variables.map((n) => values[n] ?? null), ...(softDelete && { without: notDeleted(softDelete) }) };
}

const EVERY_ROW = { sql: ['1 = 1'], variables: [] as string[] };

/** Decimals are compared as numbers, so it does not matter how they are written. */
const notDeleted = ({ column, type, value }: PublishedSoftDelete) => ({ column, value: type.kind === 'decimal' ? Number(value) : (value as string | number | boolean) });

const handshakeRequired = () =>
  conflict('The profile, the user or the change tracking changed since the handshake: handshake again', 'handshake_required');

export function checkToken(ctx: SyncContext, token: string) {
  if (token !== ctx.token) throw handshakeRequired();
}

/** The device's table hashes under the names its tables have after the ops. */
function renamedHashes(tables: Record<string, string>, ops: readonly SchemaOp[]): Map<string, string> {
  const hashes = new Map(Object.entries(tables));
  for (const op of ops) {
    if (op.op === 'dropTable') hashes.delete(op.table);
    if (op.op === 'renameTable') {
      const hash = hashes.get(op.table);
      hashes.delete(op.table);
      if (hash !== undefined) hashes.set(op.to, hash);
    }
  }
  return hashes;
}

export async function handshake(db: Db, target: TargetDb, auth: AuthenticatedDevice, input: z.output<typeof handshakeSchema>): Promise<HandshakeResult> {
  if (input.protocolVersion < 1 || input.protocolVersion > PROTOCOL_VERSION) {
    throw badRequest(`Protocol version ${input.protocolVersion} is not supported`, 'protocol_unsupported', { supported: [PROTOCOL_VERSION] });
  }
  const ctx = await syncContext(db, target, auth);
  const from = input.schema;
  const serverTime = new Date().toISOString();
  const { version, tracking } = ctx;

  if (!version || !tracking) {
    recordSync(db, auth, null, null);
    return { serverTime, profile: null, reset: from !== null, ops: [], resnapshot: [], tables: {}, verify: [], installationId: null, cursor: 0, token: ctx.token };
  }

  // The device's version, if it is one of this profile's: the device moves on from it by ops.
  const base =
    from && from.profileId === version.profileId
      ? db
          .select()
          .from(profileVersions)
          .where(and(eq(profileVersions.profileId, from.profileId), eq(profileVersions.version, from.version)))
          .get()
      : undefined;
  const diff = base?.version === version.version ? { ops: [], resnapshot: [] } : diffSchemas(base?.schema ?? null, version.schema);

  const current = tracking.version ?? 0;
  const { cursor } = input;
  // Everything is loaded again when the device's data cannot be continued: a new device or one
  // reset, another database (installation), a cursor the database never reached (restored
  // backup), or one before pruned deletes (the device was away too long to get them).
  const full = !base || input.installationId !== tracking.installationId || cursor === null || cursor > current || cursor < tracking.prunedVersion;
  const had = full ? new Map<string, string>() : renamedHashes(input.tables, diff.ops);
  const reload = new Set(diff.resnapshot);
  const resnapshot = ctx.pulled.filter((p) => full || reload.has(p.table.name) || had.get(p.table.name) !== p.hash).map((p) => p.table.name);

  recordSync(db, auth, version, full ? current : cursor);
  return {
    serverTime,
    profile: { id: version.profileId, name: ctx.profileName, version: version.version },
    reset: from !== null && !base,
    ops: diff.ops,
    resnapshot,
    tables: Object.fromEntries(ctx.pulled.map((p) => [p.table.name, p.hash])),
    verify: ctx.pulled.filter((p) => p.verify).map((p) => p.table.name),
    installationId: tracking.installationId,
    cursor: full ? current : cursor,
    token: ctx.token,
  };
}

/**
 * For the device list: where the device is and when it last synchronized; for pruning: the
 * counter it pulled up to (undefined: unchanged).
 */
function recordSync(db: Db, { device }: AuthenticatedDevice, version: ProfileVersionRow | null | undefined, cursor: number | null | undefined) {
  db.update(devices)
    .set({
      lastSyncAt: new Date(),
      ...(cursor !== undefined && { syncCursor: cursor }),
      ...(version !== undefined && { syncedProfileId: version?.profileId ?? null, syncedVersion: version?.version ?? null }),
    })
    .where(eq(devices.id, device.id))
    .run();
}

export async function snapshot(db: Db, target: TargetDb, auth: AuthenticatedDevice, input: z.output<typeof snapshotSchema>): Promise<SnapshotResult> {
  const ctx = await syncContext(db, target, auth);
  checkToken(ctx, input.token);
  const pulled = ctx.pulled.find((p) => p.table.name === input.table);
  if (!pulled) throw badRequest(`The device gets no rows of table ${input.table}`, 'unknown_table');
  const { limit } = input;
  const { table, columns, keyIndexes } = pulled;
  const after = input.after ? decodeKey(input.after, keyIndexes.length) : null;

  const rows = await read(target, (d) =>
    d.snapshotRows({
      table: table.source,
      columns: columns.map((c) => c.source),
      key: keyIndexes.map((i) => columns[i]!.source),
      after,
      filter: pulled.filter,
      limit,
    }),
  );
  const last = rows.length === limit ? rows[rows.length - 1] : undefined;
  return { rows: rows.map((r) => wireRow(columns, r)), next: last ? encodeKey(keyIndexes.map((i) => last[i])) : null };
}

export async function pull(db: Db, target: TargetDb, auth: AuthenticatedDevice, input: z.output<typeof pullSchema>): Promise<PullResult> {
  const ctx = await syncContext(db, target, auth);
  checkToken(ctx, input.token);
  if (!ctx.tracking) return { changes: [], cursor: input.cursor, more: false };
  // A cursor ahead of the database: it was restored from a backup (or replaced) since the handshake.
  // One before pruned deletes: they were removed meanwhile; the handshake loads the tables again.
  if (input.cursor > (ctx.tracking.version ?? 0) || input.cursor < ctx.tracking.prunedVersion) throw handshakeRequired();

  const tables = ctx.pulled.filter((p) => p.tracked);
  const queries: ChangeQuery[] = tables.map(({ table, columns, keyIndexes, filter }) => ({
    table: table.source,
    columns: columns.map((c) => c.source),
    key: keyIndexes.map((i) => columns[i]!.source),
    filter,
  }));
  const recorded = await read(target, (d) => d.readChanges(queries, input.cursor, input.limit));

  const changes: WireChange[] = [];
  for (const change of recorded.changes) {
    // The device's own writes (pushed through sync-link) are on it already.
    if (change.origin === auth.device.id) continue;
    const { table, columns, keyIndexes } = tables[change.table]!;
    if (change.row) {
      changes.push({ table: table.name, op: 'upsert', row: wireRow(columns, change.row) });
    } else {
      const key: WireRow = {};
      keyIndexes.forEach((i, k) => (key[columns[i]!.name] = toWire(columns[i]!.type, change.key[k])));
      changes.push({ table: table.name, op: 'delete', key });
    }
  }
  // Each page is stored by the device with its cursor; "last sync" is the completed pull.
  if (recorded.more) db.update(devices).set({ syncCursor: recorded.cursor }).where(eq(devices.id, auth.device.id)).run();
  else recordSync(db, auth, undefined, recorded.cursor);
  return { changes, cursor: recorded.cursor, more: recorded.more };
}

/*
 * The state of a set of rows: their number and the sum of a hash of every key. The sum does not
 * depend on the order or the pages the keys were read in, and /keys can continue it without the
 * server remembering anything.
 */
const NO_ROWS = `0.${'0'.repeat(32)}`;

function addKeys(state: string, keys: WireValue[][]): string {
  const [count, sum] = state.split('.') as [string, string];
  let total = BigInt(`0x${sum}`);
  for (const key of keys) total += BigInt(`0x${createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 32)}`);
  return `${Number(count) + keys.length}.${BigInt.asUintN(128, total).toString(16).padStart(32, '0')}`;
}

/** One page of the keys of the rows a device must hold; `next` as /snapshot has it. */
async function readKeys(target: TargetDb, { table, columns, keyIndexes, filter }: PulledTable, after: string | null, limit: number): Promise<{ keys: WireValue[][]; next: string | null }> {
  const key = keyIndexes.map((i) => columns[i]!);
  const names = key.map((c) => c.source);
  const rows = await read(target, (d) =>
    d.snapshotRows({ table: table.source, columns: names, key: names, after: after ? decodeKey(after, names.length) : null, filter, limit }),
  );
  const last = rows.length === limit ? rows[rows.length - 1] : undefined;
  return { keys: rows.map((r) => key.map((c, i) => toWire(c.type, r[i]))), next: last ? encodeKey(last) : null };
}

/** Keys read at once. */
const KEYS_LIMIT = 5000;

/** The state of the rows a device must hold of a table now. */
export async function rowState(target: TargetDb, pulled: PulledTable): Promise<string> {
  let state = NO_ROWS;
  let after: string | null = null;
  do {
    const page: { keys: WireValue[][]; next: string | null } = await readKeys(target, pulled, after, KEYS_LIMIT);
    state = addKeys(state, page.keys);
    after = page.next;
  } while (after !== null);
  return state;
}

/** Tells who keeps it (the live hub) which rows a device holds of a table, by their state. */
export type NoteRows = (table: string, state: string) => void;

export async function checkRows(db: Db, target: TargetDb, auth: AuthenticatedDevice, input: z.output<typeof checkRowsSchema>, note: NoteRows): Promise<CheckRowsResult> {
  const ctx = await syncContext(db, target, auth);
  checkToken(ctx, input.token);
  const changed: string[] = [];
  for (const [name, state] of Object.entries(input.tables)) {
    const pulled = ctx.pulled.find((p) => p.table.name === name);
    if (!pulled) throw badRequest(`The device gets no rows of table ${name}`, 'unknown_table');
    if (state !== null && state === (await rowState(target, pulled))) note(name, state);
    else changed.push(name);
  }
  return { changed };
}

export async function keys(db: Db, target: TargetDb, auth: AuthenticatedDevice, input: z.output<typeof keysSchema>, note: NoteRows): Promise<KeysResult> {
  const ctx = await syncContext(db, target, auth);
  checkToken(ctx, input.token);
  const pulled = ctx.pulled.find((p) => p.table.name === input.table);
  if (!pulled) throw badRequest(`The device gets no rows of table ${input.table}`, 'unknown_table');
  const pages: KeysPage[] = [];
  let state = input.state ?? NO_ROWS;
  let after = input.after;
  for (let count = 0; count < KEYS_LIMIT; count += input.limit) {
    const page = await readKeys(target, pulled, after, input.limit);
    pages.push({ after, keys: page.keys });
    state = addKeys(state, page.keys);
    after = page.next;
    if (after === null) {
      note(input.table, state);
      break;
    }
  }
  return { pages, next: after, state };
}

function wireRow(columns: PublishedColumn[], values: unknown[]): WireRow {
  const row: WireRow = {};
  columns.forEach((c, i) => (row[c.name] = toWire(c.type, values[i])));
  return row;
}

/*
 * Snapshot page cursors hold the last key exactly as the database returned it: wire values are
 * normalized (lower-case guids, ISO datetimes) and would not compare equal to the stored ones.
 */
type KeyPart = string | number | null | { n: string } | { b: string };

function encodeKey(values: unknown[]): string {
  const parts = values.map((v): KeyPart => {
    if (v === null || v === undefined) return null;
    if (typeof v === 'bigint') return { n: v.toString() };
    if (v instanceof Uint8Array) return { b: Buffer.from(v).toString('base64') };
    if (typeof v === 'number' || typeof v === 'string') return v;
    return String(v);
  });
  return Buffer.from(JSON.stringify(parts)).toString('base64url');
}

function decodeKey(text: string, length: number): SqlValue[] {
  const invalid = () => badRequest('Invalid snapshot position (after): pass `next` of the previous page', 'bad_request');
  let parts: unknown;
  try {
    parts = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  if (!Array.isArray(parts) || parts.length !== length) throw invalid();
  return parts.map((p: unknown): SqlValue => {
    if (p === null || typeof p === 'string' || typeof p === 'number') return p;
    if (typeof p === 'object' && 'n' in p && typeof p.n === 'string' && /^-?\d+$/.test(p.n)) return BigInt(p.n);
    if (typeof p === 'object' && 'b' in p && typeof p.b === 'string') return new Uint8Array(Buffer.from(p.b, 'base64'));
    throw invalid();
  });
}
