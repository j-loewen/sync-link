import { acceptsFromClient, applySchemaOps, checkWire } from '@sync-link/core';
import {
  PROTOCOL_VERSION,
  type CheckRowsResult,
  type DeviceLoginResult,
  type DeviceSchema,
  type DeviceUser,
  type HandshakeResult,
  type KeysPage,
  type KeysResult,
  type PullResult,
  type PushChange,
  type PushConflict,
  type PushRejectReason,
  type PushResult,
  type SchemaRef,
  type SchemaTable,
  type SnapshotResult,
  type WireRow,
  type WireValue,
} from '@sync-link/protocol';
import { HandshakeRequired, LocalWriteError, SyncError } from './errors';
import { LiveConnection, type LiveOptions, type LiveState, type OpenLiveSocket } from './live';
import { keyOf, rowId, type ClientStore, type OutboxEntry, type StoreTx } from './store';
import type { Transport } from './transport';
import { uuid } from './uuid';

export interface SyncClientOptions {
  store: ClientStore;
  transport: Transport;
  /** Shown to the admin, e.g. "Anna's tablet". */
  deviceName: string;
  platform?: string;
  clientVersion?: string;
  /** Rows per snapshot page and changes per pull page (1–5000). */
  pageSize?: number;
  /** Changes per push (1–1000). */
  batchSize?: number;
  /** The device's clock (tests move it). */
  now?: () => Date;
}

export interface SignedIn {
  user: DeviceUser;
  device: { id: string; name: string };
}

/** A pushed change the server did not apply as sent. */
export interface ChangeOutcome {
  table: string;
  op: PushChange['op'];
  key: WireRow;
  status: 'conflict' | 'rejected';
  conflicts?: PushConflict[];
  reason?: PushRejectReason;
  message?: string;
}

export interface SyncReport {
  /** The profile version the device has now; null: the user has no profile. */
  profile: HandshakeResult['profile'];
  /** The device dropped its tables and built them again (another profile, ...). */
  reset: boolean;
  /** Changes sent. */
  pushed: number;
  /** Conflicts and refused changes of those sent. */
  outcomes: ChangeOutcome[];
  /** Tables loaded completely. */
  loaded: string[];
  /** Changes received by pull. */
  pulled: number;
  /** Tables whose rows changed (loaded, pulled or by pushed results). */
  changedTables: string[];
}

export type ClientEvent =
  | { type: 'syncing' }
  | { type: 'synced'; report: SyncReport }
  | { type: 'error'; error: SyncError }
  | { type: 'schema'; schema: DeviceSchema }
  | { type: 'live'; state: LiveState };

const META = {
  deviceId: 'deviceId',
  deviceToken: 'deviceToken',
  account: 'account',
  schema: 'schema',
  ref: 'ref',
  installationId: 'installationId',
  cursor: 'cursor',
  /** Hashes of tables whose snapshot is complete. */
  hashes: 'hashes',
  /** Hashes of the last handshake, kept for the tables still to load. */
  pendingHashes: 'pendingHashes',
  /** Table → the server's state for exactly the rows the table holds; kept only while that is sure. */
  rowStates: 'rowStates',
  /** Temporary keys count down from -1 and are never used twice: the server remembers them. */
  nextKey: 'nextKey',
  /** The batch being sent: { batchId, schema }. */
  sending: 'sending',
  lastSync: 'lastSync',
} as const;

interface Sending {
  batchId: string;
  schema: SchemaRef;
}

/**
 * A device's side of sync-link (docs/protocol.md, "The client contract"): local writes go to the
 * local tables and an outbox in one transaction; `sync()` sends the outbox and brings the tables
 * up to date. Every step that stores something is one local transaction, so an app that is killed
 * or loses its connection at any point continues with the next `sync()`.
 */
export class SyncClient {
  private readonly store: ClientStore;
  private readonly transport: Transport;
  private readonly pageSize: number;
  private readonly batchSize: number;
  private readonly now: () => Date;
  private schemaNow: DeviceSchema = { tables: [] };
  private queue: Promise<unknown> = Promise.resolve();
  private running: Promise<SyncReport> | null = null;
  /** The run after the current one, shared by everyone who asked meanwhile. */
  private queued: Promise<SyncReport> | null = null;
  private readonly listeners = new Set<(e: ClientEvent) => void>();
  /** From the handshake of the current run. */
  private runToken = '';
  /** The device token the current run signs its requests with. */
  private deviceTokenOfRun: string | null = null;
  private live: LiveConnection | null = null;
  private liveSetup: { open: OpenLiveSocket; options: LiveOptions } | null = null;

  private constructor(private readonly options: SyncClientOptions) {
    this.store = options.store;
    this.transport = options.transport;
    this.pageSize = options.pageSize ?? 500;
    this.batchSize = Math.min(options.batchSize ?? 200, 1000);
    this.now = options.now ?? (() => new Date());
  }

  /** Opens a client on its local database (creating the device id the first time). */
  static async open(options: SyncClientOptions): Promise<SyncClient> {
    const client = new SyncClient(options);
    await client.tx(async (tx) => {
      if (!(await tx.getMeta<string>(META.deviceId))) await tx.setMeta(META.deviceId, uuid());
      client.schemaNow = (await tx.getMeta<DeviceSchema>(META.schema)) ?? { tables: [] };
    });
    return client;
  }

  async close(): Promise<void> {
    this.stopLive();
    await this.running?.catch(() => undefined);
    await this.queue.catch(() => undefined);
    await this.store.close();
  }

  /** Events: sync runs, errors, schema changes. Returns the unsubscribe function. */
  subscribe(listener: (e: ClientEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(e: ClientEvent) {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        // A listener's error is the app's.
      }
    }
  }

  /** The tables the device has now. */
  get schema(): DeviceSchema {
    return this.schemaNow;
  }

  /** Local transactions run one after another. */
  private tx<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T> {
    const run = this.queue.then(() => this.store.transaction(fn));
    this.queue = run.catch(() => undefined);
    return run;
  }

  // --- account ---

  async deviceId(): Promise<string> {
    return this.tx(async (tx) => (await tx.getMeta<string>(META.deviceId))!);
  }

  /** The signed-in user and device; null: not signed in (or the token stopped working). */
  async account(): Promise<SignedIn | null> {
    return this.tx(async (tx) => ((await tx.getMeta<string>(META.deviceToken)) ? tx.getMeta<SignedIn>(META.account) : null));
  }

  /**
   * Signs the device in. Another user than the last one gets an empty device: the tables of the
   * last user are dropped (refused while that user's changes are not sent: `pending_changes`).
   */
  async login(username: string, password: string): Promise<SignedIn> {
    const { deviceId, last, pending } = await this.tx(async (tx) => ({
      deviceId: (await tx.getMeta<string>(META.deviceId))!,
      last: await tx.getMeta<SignedIn>(META.account),
      pending: await tx.outboxCount(),
    }));
    const res = await this.call<DeviceLoginResult>('POST', '/sync/v1/login', {
      username,
      password,
      deviceId,
      deviceName: this.options.deviceName,
      platform: this.options.platform ?? '',
      clientVersion: this.options.clientVersion ?? '',
    }, null);
    const otherUser = last !== null && last.user.id !== res.user.id;
    if (otherUser && pending > 0) {
      throw new SyncError('pending_changes', `${last.user.username} has ${pending} changes that are not sent yet: sign in as ${last.user.username} and synchronize first`);
    }
    const account: SignedIn = { user: res.user, device: res.device };
    await this.tx(async (tx) => {
      if (otherUser) await this.forgetData(tx);
      await tx.setMeta(META.deviceToken, res.token);
      await tx.setMeta(META.account, account);
    });
    // A live connection that ended with the old token starts again.
    if (this.liveSetup) this.connectLive();
    return account;
  }

  /** Signs the device out on the server; local data and unsent changes stay. */
  async logout(): Promise<void> {
    const token = await this.tx((tx) => tx.getMeta<string>(META.deviceToken));
    if (token) {
      try {
        await this.call('POST', '/sync/v1/logout', {}, token);
      } catch (err) {
        if (!(err instanceof SyncError && (err.signedOut || err.code === 'offline'))) throw err;
      }
    }
    await this.tx((tx) => tx.setMeta(META.deviceToken, null));
  }

  // --- live notifications ---

  /**
   * Keeps a WebSocket to the server open and syncs when it says so (and after each reconnect).
   * Reconnects with backoff; stops for good when the device is signed out, blocked or replaced
   * (an `error` event says why). Signing in again starts it again.
   */
  startLive(open: OpenLiveSocket, options: LiveOptions = {}) {
    this.liveSetup = { open, options };
    this.connectLive();
  }

  stopLive() {
    this.liveSetup = null;
    this.live?.stop();
    this.live = null;
  }

  private connectLive() {
    this.live?.stop();
    const setup = this.liveSetup!;
    const live = new LiveConnection(
      setup.open,
      {
        token: () => this.tx((tx) => tx.getMeta<string>(META.deviceToken)),
        sync: () => void this.sync().catch(() => undefined), // failures are `error` events
        state: (state) => {
          if (this.live === live) this.emit({ type: 'live', state });
        },
        ended: (code, message) => {
          if (this.live !== live) return;
          if (code === 'invalid_token') void this.tx((tx) => tx.setMeta(META.deviceToken, null)).catch(() => undefined);
          this.emit({ type: 'error', error: new SyncError(code, message) });
        },
      },
      setup.options,
    );
    this.live = live;
    live.start();
  }

  // --- local writes ---

  private table(name: string): SchemaTable {
    const t = this.schemaNow.tables.find((s) => s.name === name);
    if (!t) throw new LocalWriteError('unknown_table', `No table ${name} on this device`);
    return t;
  }

  private checkValues(t: SchemaTable, values: WireRow, { keys }: { keys: boolean }) {
    if (!acceptsFromClient(t.direction)) throw new LocalWriteError('not_writable', `${t.name} only comes from the server`);
    for (const [name, value] of Object.entries(values)) {
      const column = t.columns.find((c) => c.name === name);
      if (!column) throw new LocalWriteError('unknown_column', `No column ${t.name}.${name}`);
      if (!keys && t.primaryKey.includes(name)) throw new LocalWriteError('key_change', `${name} is part of the key: delete the row and insert it instead`);
      if (!acceptsFromClient(column.direction)) throw new LocalWriteError('not_writable', `${t.name}.${name} only comes from the server`);
      if (value === null) {
        if (!column.nullable || t.primaryKey.includes(name)) throw new LocalWriteError('invalid_value', `${t.name}.${name} cannot be empty`);
        continue;
      }
      const error = checkWire(column.type, value);
      if (error) throw new LocalWriteError('invalid_value', `${t.name}.${name}: ${error}`);
    }
  }

  /**
   * Inserts a row. In a table whose key the server assigns, leave the key out: the row gets a
   * temporary (negative) key and its final one when it is synchronized. Returns the row as stored.
   */
  async insert(table: string, values: WireRow): Promise<WireRow> {
    return this.tx(async (tx) => {
      const t = this.table(table);
      const row = { ...values };
      if (t.serverAssignedKey && (row[t.primaryKey[0]!] ?? null) === null) {
        const next = (await tx.getMeta<number>(META.nextKey)) ?? -1;
        await tx.setMeta(META.nextKey, next - 1);
        row[t.primaryKey[0]!] = next;
      }
      this.checkValues(t, row, { keys: true });
      for (const k of t.primaryKey) if ((row[k] ?? null) === null) throw new LocalWriteError('required', `${t.name}.${k} is part of the key and needs a value`);
      for (const c of t.columns) {
        if (c.required && (row[c.name] ?? null) === null) throw new LocalWriteError('required', `${t.name}.${c.name} needs a value`);
      }
      if (await tx.getRow(t, keyOf(t, row))) throw new LocalWriteError('row_exists', `${t.name} has a row with this key already`);
      await tx.putRow(t, row);
      await tx.addOutbox(t.name, rowId(t, row), { op: 'insert', table: t.name, row, changedAt: this.now().toISOString() });
      return row;
    });
  }

  /** Changes columns of a row (not its key, not columns that only come from the server). */
  async update(table: string, key: WireRow, values: WireRow): Promise<WireRow> {
    return this.tx(async (tx) => {
      const t = this.table(table);
      this.checkValues(t, values, { keys: false });
      const current = await tx.getRow(t, keyOf(t, key));
      if (!current) throw new LocalWriteError('row_missing', `${t.name} has no row with this key`);
      const id = rowId(t, current);
      const updated = { ...current, ...values };
      await tx.putRow(t, updated);
      if (Object.keys(values).length === 0) return updated;
      // An insert not sent yet just sends the new values.
      const insert = (await tx.outbox({ table: t.name, rowId: id, unsent: true })).find((e) => e.change.op === 'insert');
      if (insert && insert.change.op === 'insert') {
        await tx.updateOutbox(insert.seq, id, { ...insert.change, row: { ...insert.change.row, ...values } });
        return updated;
      }
      // The base is the value this change starts from: the server applies the device's changes in order.
      const base = Object.fromEntries(Object.keys(values).map((n) => [n, current[n] ?? null]));
      await tx.addOutbox(t.name, id, { op: 'update', table: t.name, key: keyOf(t, current), values, base, changedAt: this.now().toISOString() });
      return updated;
    });
  }

  /** Deletes a row. */
  async delete(table: string, key: WireRow): Promise<void> {
    return this.tx(async (tx) => {
      const t = this.table(table);
      if (!acceptsFromClient(t.direction)) throw new LocalWriteError('not_writable', `${t.name} only comes from the server`);
      const current = await tx.getRow(t, keyOf(t, key));
      if (!current) throw new LocalWriteError('row_missing', `${t.name} has no row with this key`);
      const id = rowId(t, current);
      await tx.deleteRow(t, current);
      // A row the server never got: its changes are dropped instead of sent.
      const unsent = await tx.outbox({ table: t.name, rowId: id, unsent: true });
      if (unsent.some((e) => e.change.op === 'insert')) {
        await tx.deleteOutbox(unsent.map((e) => e.seq));
        return;
      }
      await tx.addOutbox(t.name, id, { op: 'delete', table: t.name, key: keyOf(t, current), base: current, changedAt: this.now().toISOString() });
    });
  }

  /** A row by its key, or null. */
  async get(table: string, key: WireRow): Promise<WireRow | null> {
    return this.tx(async (tx) => {
      const t = this.schemaNow.tables.find((s) => s.name === table);
      return t ? tx.getRow(t, keyOf(t, key)) : null;
    });
  }

  /** All rows of a table, in key order. */
  async rows(table: string): Promise<WireRow[]> {
    return this.tx(async (tx) => {
      const t = this.schemaNow.tables.find((s) => s.name === table);
      return t ? tx.rows(t) : [];
    });
  }

  /** Local changes not sent yet (also those of a batch whose answer has not arrived). */
  async pendingChanges(): Promise<number> {
    return this.tx((tx) => tx.outboxCount());
  }

  // --- sync ---

  /**
   * Sends the local changes and brings the tables up to date. While a run is going on, another
   * call waits for it and then runs once more (changes made meanwhile are sent too).
   */
  sync(): Promise<SyncReport> {
    if (this.running) {
      this.queued ??= this.running
        .catch(() => undefined)
        .then(() => {
          this.queued = null;
          return this.sync();
        });
      return this.queued;
    }
    const run = this.syncRun().finally(() => {
      this.running = null;
    });
    this.running = run;
    return run;
  }

  private async syncRun(): Promise<SyncReport> {
    this.deviceTokenOfRun = null;
    this.emit({ type: 'syncing' });
    try {
      const report = await this.syncAttempts();
      await this.tx((tx) => tx.setMeta(META.lastSync, this.now().toISOString()));
      this.emit({ type: 'synced', report });
      return report;
    } catch (err) {
      const error = err instanceof SyncError ? err : new SyncError('client_error', err instanceof Error ? err.message : String(err));
      // Signed out: forget the token the run used, not one of a sign-in while the run went on.
      if (error.signedOut) await this.forgetToken(this.deviceTokenOfRun);
      this.emit({ type: 'error', error });
      throw error;
    }
  }

  /** Forgets the device token if it is still `token` (a sign-in meanwhile keeps its own). */
  private forgetToken(token: string | null) {
    return this.tx(async (tx) => {
      if (token !== null && (await tx.getMeta<string>(META.deviceToken)) === token) await tx.setMeta(META.deviceToken, null);
    });
  }

  private async syncAttempts(): Promise<SyncReport> {
    const report: SyncReport = { profile: null, reset: false, pushed: 0, outcomes: [], loaded: [], pulled: 0, changedTables: [] };
    const changed = new Set<string>();
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const token = await this.tx((tx) => tx.getMeta<string>(META.deviceToken));
        this.deviceTokenOfRun = token;
        if (!token) throw new SyncError('not_signed_in', 'Sign in first');
        const h = await this.requestHandshake(token);
        this.runToken = h.token;
        await this.pushAll(token, report, changed);
        const applied = await this.applyHandshake(h);
        if (!applied) continue; // the device could not continue its schema: from an empty one
        report.profile = h.profile;
        report.reset ||= h.reset;
        for (const table of h.resnapshot) {
          await this.snapshot(token, table);
          report.loaded.push(table);
          changed.add(table);
        }
        for (;;) {
          const page = await this.pullPage(token, changed);
          report.pulled += page.changes.length;
          if (!page.more) break;
        }
        if (h.verify?.length) await this.verify(token, h.verify, changed);
        report.changedTables = [...changed].sort();
        return report;
      } catch (err) {
        if (!(err instanceof HandshakeRequired)) throw err;
      }
    }
    throw new SyncError('handshake_loop', 'The server asked for a new handshake again and again');
  }

  private async call<T>(method: 'GET' | 'POST', path: string, body: unknown, token: string | null): Promise<T> {
    let res: { status: number; body: unknown };
    try {
      res = await this.transport.request(method, path, body, token);
    } catch (err) {
      throw new SyncError('offline', `The server cannot be reached: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (res.status >= 200 && res.status < 300) return res.body as T;
    const e = (res.body ?? {}) as { error?: string; message?: string; details?: unknown };
    if (res.status === 409 && e.error === 'handshake_required') throw new HandshakeRequired();
    throw new SyncError(e.error ?? 'http_error', e.message ?? `HTTP ${res.status}`, res.status, e.details);
  }

  private async requestHandshake(token: string): Promise<HandshakeResult> {
    const state = await this.tx(async (tx) => ({
      protocolVersion: PROTOCOL_VERSION,
      schema: await tx.getMeta<SchemaRef>(META.ref),
      installationId: await tx.getMeta<string>(META.installationId),
      cursor: await tx.getMeta<number>(META.cursor),
      tables: (await tx.getMeta<Record<string, string>>(META.hashes)) ?? {},
    }));
    return this.call<HandshakeResult>('POST', '/sync/v1/handshake', state, token);
  }

  /** Sends the batch in flight again, then the outbox, batch by batch. */
  private async pushAll(token: string, report: SyncReport, changed: Set<string>) {
    for (;;) {
      // Moving changes from the outbox to a batch is one local transaction.
      const batch = await this.tx(async (tx) => {
        const sending = await tx.getMeta<Sending>(META.sending);
        if (sending) return { sending, entries: await tx.outbox({ batchId: sending.batchId }) };
        const ref = await tx.getMeta<SchemaRef>(META.ref);
        if (!ref || (await tx.outboxCount()) === 0) return null;
        const next: Sending = { batchId: uuid(), schema: ref };
        if ((await tx.assignBatch(next.batchId, this.batchSize)) === 0) return null;
        await tx.setMeta(META.sending, next);
        return { sending: next, entries: await tx.outbox({ batchId: next.batchId }) };
      });
      if (!batch) return;
      if (batch.entries.length === 0) {
        await this.tx((tx) => tx.setMeta(META.sending, null));
        continue;
      }
      const res = await this.call<PushResult>(
        'POST',
        '/sync/v1/push',
        { token: this.runToken, batchId: batch.sending.batchId, schema: batch.sending.schema, clientTime: this.now().toISOString(), changes: batch.entries.map((e) => e.change) },
        token,
      );
      if (res.results.length !== batch.entries.length) throw new SyncError('bad_response', 'The push answer does not have one result per change');
      // One local transaction: the results, and the batch is done.
      await this.tx(async (tx) => {
        await tx.deleteOutbox(batch.entries.map((e) => e.seq));
        await tx.setMeta(META.sending, null);
        await this.storeResults(tx, batch.entries, res, report, changed);
      });
      report.pushed += batch.entries.length;
    }
  }

  private async storeResults(tx: StoreTx, entries: OutboxEntry[], res: PushResult, report: SyncReport, changed: Set<string>) {
    // The batch was made on the schema the device still has (it pushes before applying ops).
    for (const [i, r] of res.results.entries()) {
      const { change } = entries[i]!;
      // The app changed which rows the table holds, or the server does.
      if (change.op !== 'update' || r.row === null) await this.forgetRowStates(tx, [change.table]);
      const t = this.schemaNow.tables.find((s) => s.name === change.table);
      const sentKey = change.op === 'insert' ? change.row : change.key;
      if (r.status !== 'applied') {
        report.outcomes.push({
          table: change.table,
          op: change.op,
          key: t ? keyOf(t, sentKey) : sentKey,
          status: r.status,
          ...(r.conflicts && { conflicts: r.conflicts }),
          ...(r.reason && { reason: r.reason }),
          ...(r.message && { message: r.message }),
        });
      }
      if (!t) continue;
      let key = keyOf(t, sentKey);
      if (r.key) {
        const final = { ...key, ...r.key };
        await this.moveKey(tx, t, key, final);
        key = final;
      }
      if (r.row === undefined) continue;
      changed.add(t.name);
      if (r.row === null) await this.forget(tx, t, key);
      else await this.receive(tx, t, r.row);
    }
  }

  /** A row got its final key: the row, its unsent changes and the references to it move to it. */
  private async moveKey(tx: StoreTx, t: SchemaTable, from: WireRow, to: WireRow) {
    const fromId = rowId(t, from);
    const toId = rowId(t, to);
    if (fromId === toId) return;
    if (await tx.getRow(t, from)) await tx.changeKey(t, from, to);
    for (const e of await tx.outbox({ table: t.name, rowId: fromId })) {
      const c = e.change;
      if (c.op === 'insert') await tx.updateOutbox(e.seq, toId, { ...c, row: { ...c.row, ...to } });
      else await tx.updateOutbox(e.seq, toId, { ...c, key: { ...to } });
    }
    // References from other tables (single-column keys: the server assigns only those).
    if (t.primaryKey.length !== 1) return;
    const oldValue = from[t.primaryKey[0]!]!;
    const newValue = to[t.primaryKey[0]!]!;
    for (const other of this.schemaNow.tables) {
      for (const fk of other.foreignKeys ?? []) {
        if (fk.refTable !== t.name || fk.columns.length !== 1 || fk.refColumns[0] !== t.primaryKey[0]) continue;
        const column = fk.columns[0]!;
        await tx.replaceValue(other, column, oldValue, newValue);
        for (const e of await tx.outbox({ table: other.name })) {
          const c = e.change;
          if (c.op === 'insert' && c.row[column] === oldValue) await tx.updateOutbox(e.seq, e.rowId, { ...c, row: { ...c.row, [column]: newValue } });
          if (c.op === 'update' && c.values[column] === oldValue) await tx.updateOutbox(e.seq, e.rowId, { ...c, values: { ...c.values, [column]: newValue } });
        }
      }
    }
  }

  /**
   * Columns of a row with unsent local changes: they keep their local values when the server's row
   * arrives. 'row': an insert or delete is unsent, the row stays as it is.
   */
  private async pendingColumns(tx: StoreTx, t: SchemaTable, id: string): Promise<Set<string> | 'row' | null> {
    const entries = await tx.outbox({ table: t.name, rowId: id });
    if (entries.length === 0) return null;
    const columns = new Set<string>();
    for (const { change } of entries) {
      if (change.op !== 'update') return 'row';
      for (const n of Object.keys(change.values)) columns.add(n);
    }
    return columns;
  }

  /** A row as the server has it: stored, except columns with unsent local changes. */
  private async receive(tx: StoreTx, t: SchemaTable, row: WireRow) {
    const pending = await this.pendingColumns(tx, t, rowId(t, row));
    if (pending === 'row') return;
    const keep = { ...row };
    if (pending) for (const n of pending) delete keep[n];
    await tx.putRow(t, keep);
  }

  /** The server says the device must not hold the row (unless it has unsent changes of it). */
  private async forget(tx: StoreTx, t: SchemaTable, key: WireRow) {
    if ((await this.pendingColumns(tx, t, rowId(t, key))) === null) await tx.deleteRow(t, key);
  }

  /**
   * The handshake's local transaction: ops, schema, installation, cursor, hashes. False when the
   * device's schema could not be continued: it is empty now, and the run starts again.
   */
  private async applyHandshake(h: HandshakeResult): Promise<boolean> {
    try {
      await this.tx(async (tx) => {
        // The app may have written while the outbox was sent: those changes go first.
        if ((await tx.outboxCount()) > 0) throw new HandshakeRequired();
        let schema = this.schemaNow;
        if (h.reset) {
          await tx.dropTables(schema.tables);
          schema = { tables: [] };
        }
        for (const op of h.ops) {
          const after = applySchemaOps(schema, [op]);
          await tx.applyOp(op, schema, after);
          schema = after;
        }
        await tx.setMeta(META.schema, schema);
        await tx.setMeta(META.ref, h.profile ? { profileId: h.profile.id, version: h.profile.version } : null);
        await tx.setMeta(META.installationId, h.installationId);
        await tx.setMeta(META.cursor, h.cursor);
        await tx.setMeta(META.pendingHashes, h.tables);
        await tx.setMeta(META.hashes, Object.fromEntries(Object.entries(h.tables).filter(([name]) => !h.resnapshot.includes(name))));
        await this.forgetRowStates(tx, h.reset || h.ops.length > 0 ? null : h.resnapshot);
        const changedSchema = JSON.stringify(schema) !== JSON.stringify(this.schemaNow);
        this.schemaNow = schema;
        if (changedSchema) this.emit({ type: 'schema', schema });
      });
      return true;
    } catch (err) {
      if (err instanceof HandshakeRequired) throw err;
      // An op that does not fit: start from an empty schema (the outbox is empty).
      await this.tx(async (tx) => {
        await this.forgetData(tx);
      });
      return false;
    }
  }

  /** Drops the synchronized tables and forgets the sync state (not the account, not the outbox). */
  private async forgetData(tx: StoreTx) {
    await tx.dropTables(this.schemaNow.tables);
    for (const key of [META.schema, META.ref, META.installationId, META.cursor, META.hashes, META.pendingHashes, META.rowStates]) await tx.setMeta(key, null);
    this.schemaNow = { tables: [] };
    this.emit({ type: 'schema', schema: this.schemaNow });
  }

  /** Loads a table completely, removes the rows it did not get (unless changed locally), then keeps its hash. */
  private async snapshot(token: string, table: string) {
    const t = this.schemaNow.tables.find((s) => s.name === table);
    if (!t) throw new SyncError('bad_response', `The server lists ${table} to load, but the device has no such table`);
    const seen = new Set<string>();
    let after: string | null = null;
    for (;;) {
      const page: SnapshotResult = await this.call<SnapshotResult>('POST', '/sync/v1/snapshot', { token: this.runToken, table, after, limit: this.pageSize }, token);
      const last = page.next === null;
      await this.tx(async (tx) => {
        for (const row of page.rows) {
          await this.receive(tx, t, row);
          seen.add(rowId(t, row));
        }
        if (!last) return;
        for (const key of await tx.keys(t)) if (!seen.has(rowId(t, key))) await this.forget(tx, t, key);
        const pending = (await tx.getMeta<Record<string, string>>(META.pendingHashes)) ?? {};
        const hashes = (await tx.getMeta<Record<string, string>>(META.hashes)) ?? {};
        if (pending[table] !== undefined) await tx.setMeta(META.hashes, { ...hashes, [table]: pending[table] });
      });
      if (last) return;
      after = page.next;
    }
  }

  /** One page of changes, stored with its cursor. */
  private async pullPage(token: string, changed: Set<string>): Promise<PullResult> {
    const cursor = await this.tx((tx) => tx.getMeta<number>(META.cursor));
    const page = await this.call<PullResult>('POST', '/sync/v1/pull', { token: this.runToken, cursor: cursor ?? 0, limit: this.pageSize }, token);
    await this.tx(async (tx) => {
      const known = new Set(Object.keys((await tx.getMeta<Record<string, string>>(META.rowStates)) ?? {}));
      const stale = new Set<string>();
      for (const change of page.changes) {
        const t = this.schemaNow.tables.find((s) => s.name === change.table);
        if (!t) continue;
        changed.add(t.name);
        // A row comes or goes: the table's state is no longer known.
        if (known.has(t.name) && !stale.has(t.name)) {
          const held = (await tx.getRow(t, keyOf(t, change.op === 'upsert' ? change.row : change.key))) !== null;
          if (held !== (change.op === 'upsert')) stale.add(t.name);
        }
        if (change.op === 'upsert') await this.receive(tx, t, change.row);
        else await this.forget(tx, t, keyOf(t, change.key));
      }
      await this.forgetRowStates(tx, [...stale]);
      await tx.setMeta(META.cursor, page.cursor);
    });
    return page;
  }

  /** Forgets which rows tables hold (null: all of them), so the next check gets their keys. */
  private async forgetRowStates(tx: StoreTx, tables: string[] | null) {
    const states = await tx.getMeta<Record<string, string>>(META.rowStates);
    if (!states || (tables && !tables.some((t) => t in states))) return;
    await tx.setMeta(META.rowStates, tables && Object.fromEntries(Object.entries(states).filter(([t]) => !tables.includes(t))));
  }

  /** Corrects tables whose rows depend on more than the row itself: pulls do not tell of those. */
  private async verify(token: string, tables: string[], changed: Set<string>) {
    const states = (await this.tx((tx) => tx.getMeta<Record<string, string>>(META.rowStates))) ?? {};
    const body = { token: this.runToken, tables: Object.fromEntries(tables.map((t) => [t, states[t] ?? null])) };
    const res = await this.call<CheckRowsResult>('POST', '/sync/v1/check', body, token);
    for (const table of res.changed) await this.correctRows(token, table, changed);
  }

  /** Gets the keys of all rows the table must hold, removes the other rows and loads the missing ones. */
  private async correctRows(token: string, table: string, changed: Set<string>) {
    const t = this.schemaNow.tables.find((s) => s.name === table);
    if (!t) throw new SyncError('bad_response', `The server lists ${table} to check, but the device has no such table`);
    const pages: KeysPage[] = [];
    let state: string | null = null;
    let after: string | null = null;
    do {
      const res: KeysResult = await this.call<KeysResult>('POST', '/sync/v1/keys', { token: this.runToken, table, after, state, limit: this.pageSize }, token);
      pages.push(...res.pages);
      state = res.state;
      after = res.next;
    } while (after !== null);
    // rowId() of a key whose values come as a list in key order.
    const wanted = new Set(pages.flatMap((p) => p.keys.map((k) => JSON.stringify(k))));
    /** Keeps the state if the table holds exactly the wanted rows (unsent changes may prevent it). */
    const settle = async (tx: StoreTx, held: Set<string>) => {
      if (held.size !== wanted.size || [...held].some((id) => !wanted.has(id))) return;
      await tx.setMeta(META.rowStates, { ...(await tx.getMeta<Record<string, string>>(META.rowStates)), [table]: state });
    };

    const load = await this.tx(async (tx) => {
      await this.forgetRowStates(tx, [table]);
      const held = new Set<string>();
      for (const key of await tx.keys(t)) {
        const id = rowId(t, key);
        if (wanted.has(id) || (await this.pendingColumns(tx, t, id)) !== null) {
          held.add(id);
          continue;
        }
        await tx.deleteRow(t, key);
        changed.add(table);
      }
      // Rows deleted here and not sent yet are missing on purpose.
      const deleted = new Set((await tx.outbox({ table })).filter((e) => e.change.op === 'delete').map((e) => e.rowId));
      const missing = pages.filter((p) => p.keys.some((k) => !held.has(JSON.stringify(k)) && !deleted.has(JSON.stringify(k))));
      if (missing.length === 0) await settle(tx, held);
      return missing;
    });
    if (load.length === 0) return;
    changed.add(table);
    for (const [i, { after: from }] of load.entries()) {
      const page = await this.call<SnapshotResult>('POST', '/sync/v1/snapshot', { token: this.runToken, table, after: from, limit: this.pageSize }, token);
      await this.tx(async (tx) => {
        for (const row of page.rows) await this.receive(tx, t, row);
        if (i === load.length - 1) await settle(tx, new Set((await tx.keys(t)).map((key) => rowId(t, key))));
      });
    }
  }
}

export type { WireRow, WireValue };
