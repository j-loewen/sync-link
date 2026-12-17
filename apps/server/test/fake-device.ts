import { randomUUID } from 'node:crypto';
import { applySchemaOps } from '@sync-link/core';
import type { CheckRowsResult, DeviceSchema, HandshakeResult, KeysPage, KeysResult, PullResult, PushChange, PushResult, SchemaRef, SnapshotResult, WireRow } from '@sync-link/protocol';
import type { deviceClient } from './helpers';

export class HandshakeRequired extends Error {}

type Outgoing = PushChange & { table: string };

/**
 * A scripted device that follows the client contract of docs/protocol.md with its tables in
 * memory. Every "local transaction" of the contract is one synchronous step here, so stopping
 * between two awaits is what an app crash or a lost connection does to a real client.
 */
export class FakeDevice {
  schema: DeviceSchema = { tables: [] };
  ref: SchemaRef | null = null;
  installationId: string | null = null;
  cursor: number | null = null;
  /** Hashes of tables whose snapshot is complete. */
  hashes: Record<string, string> = {};
  /** The server's state for exactly the rows a table holds; kept only while that is sure. */
  rowStates: Record<string, string> = {};
  /** Behaves like a client from before /check. */
  oldClient = false;
  /** Tables the last sync had to get the keys of. */
  corrected: string[] = [];
  /** table → key (JSON of the key values) → row */
  data = new Map<string, Map<string, WireRow>>();
  /** table → key → the row as the device last got it from the server (the bases of its changes). */
  server = new Map<string, Map<string, WireRow>>();
  /** Local changes not sent yet, oldest first. */
  outbox: Outgoing[] = [];
  /** The batch being sent: sent again, with the same id, until its result arrives. */
  sending: { batchId: string; schema: SchemaRef; changes: Outgoing[] } | null = null;
  /** The device's clock minus the server's. */
  clockSkewMs = 0;
  /** From the last handshake. */
  token = '';
  pending: Record<string, string> = {};
  handshakes: HandshakeResult[] = [];
  pushes: PushResult[] = [];
  nextTemporaryKey = -1;

  constructor(
    readonly http: ReturnType<typeof deviceClient>,
    readonly pageSize = 500,
    readonly batchSize = 100,
  ) {}

  private async call<T>(url: string, body: unknown): Promise<T> {
    const res = await this.http.post(url, body);
    if (res.statusCode === 409 && (res.json() as { error: string }).error === 'handshake_required') throw new HandshakeRequired();
    if (res.statusCode !== 200) throw new Error(`${url}: ${res.statusCode} ${res.body}`);
    return res.json() as T;
  }

  private now = () => new Date(Date.now() + this.clockSkewMs).toISOString();

  private tableDef(table: string) {
    const t = this.schema.tables.find((s) => s.name === table);
    if (!t) throw new Error(`No table ${table} on the device`);
    return t;
  }

  keyOf(table: string, row: WireRow): string {
    return JSON.stringify(this.tableDef(table).primaryKey.map((k) => row[k]));
  }

  private rowsOf(map: Map<string, Map<string, WireRow>>, table: string) {
    let rows = map.get(table);
    if (!rows) map.set(table, (rows = new Map()));
    return rows;
  }

  /** Columns of a row with unsent local changes (they keep their local values when the server's row arrives). */
  private pendingColumns(table: string, key: string): Set<string> | 'row' | null {
    const cols = new Set<string>();
    for (const c of [...(this.sending?.changes ?? []), ...this.outbox]) {
      if (c.table !== table) continue;
      const k = c.op === 'insert' ? this.keyOf(table, c.row) : this.keyOf(table, c.key);
      if (k !== key) continue;
      if (c.op !== 'update') return 'row';
      for (const n of Object.keys(c.values)) cols.add(n);
    }
    return cols.size > 0 ? cols : null;
  }

  // --- the app writes locally ---

  insert(table: string, row: WireRow): WireRow {
    const t = this.tableDef(table);
    const full = { ...row };
    if (t.serverAssignedKey && full[t.primaryKey[0]!] === undefined) full[t.primaryKey[0]!] = this.nextTemporaryKey--;
    this.rowsOf(this.data, table).set(this.keyOf(table, full), full);
    this.outbox.push({ op: 'insert', table, row: full, changedAt: this.now() });
    return full;
  }

  update(table: string, keyRow: WireRow, values: WireRow) {
    const key = this.keyOf(table, keyRow);
    const row = this.data.get(table)?.get(key);
    if (!row) throw new Error(`No row ${key} in ${table}`);
    // The base of a column is its value before this change: the server applies the device's changes in order.
    const base: WireRow = Object.fromEntries(Object.keys(values).map((n) => [n, row[n] ?? null]));
    Object.assign(row, values);
    const pk = Object.fromEntries(this.tableDef(table).primaryKey.map((k) => [k, row[k]!]));
    this.outbox.push({ op: 'update', table, key: pk, values, base, changedAt: this.now() });
  }

  delete(table: string, keyRow: WireRow) {
    const key = this.keyOf(table, keyRow);
    // The base is the row as the device has it, its unsent changes included (they are applied first).
    const base = { ...(this.data.get(table)?.get(key) ?? this.server.get(table)?.get(key) ?? {}) };
    this.data.get(table)?.delete(key);
    const pk = Object.fromEntries(this.tableDef(table).primaryKey.map((k) => [k, keyRow[k]!]));
    this.outbox.push({ op: 'delete', table, key: pk, base, changedAt: this.now() });
  }

  // --- storing what the server sends ---

  /** A row as the server has it: stored, except columns with unsent local changes. */
  private receive(table: string, row: WireRow) {
    const key = this.keyOf(table, row);
    this.rowsOf(this.server, table).set(key, { ...row });
    const pending = this.pendingColumns(table, key);
    if (pending === 'row') return;
    const rows = this.rowsOf(this.data, table);
    const local = rows.get(key);
    const merged = { ...local, ...row };
    if (pending && local) for (const n of pending) merged[n] = local[n] ?? null;
    rows.set(key, merged);
  }

  private forget(table: string, key: string) {
    this.server.get(table)?.delete(key);
    if (this.pendingColumns(table, key) === null) this.data.get(table)?.delete(key);
  }

  // --- the protocol ---

  async requestHandshake(): Promise<HandshakeResult> {
    return this.call<HandshakeResult>('/sync/v1/handshake', {
      protocolVersion: 1,
      schema: this.ref,
      installationId: this.installationId,
      cursor: this.cursor,
      tables: this.hashes,
    });
  }

  /** The handshake's local transaction: ops, schema, installation, cursor, hashes. */
  applyHandshake(h: HandshakeResult) {
    if (this.outbox.length > 0 || this.sending) throw new Error('Push the outbox before applying a handshake');
    this.handshakes.push(h);
    if (h.reset) {
      this.schema = { tables: [] };
      this.data.clear();
      this.server.clear();
    }
    for (const op of h.ops) {
      for (const map of [this.data, this.server]) {
        switch (op.op) {
          case 'createTable':
            map.set(op.table.name, new Map());
            break;
          case 'dropTable':
            map.delete(op.table);
            break;
          case 'renameTable':
            map.set(op.to, map.get(op.table) ?? new Map());
            map.delete(op.table);
            break;
          case 'addColumn':
            for (const row of map.get(op.table)?.values() ?? []) row[op.column.name] = null;
            break;
          case 'dropColumn':
            for (const row of map.get(op.table)?.values() ?? []) delete row[op.column];
            break;
          case 'renameColumn':
            for (const row of map.get(op.table)?.values() ?? []) {
              row[op.to] = row[op.column] ?? null;
              delete row[op.column];
            }
            break;
          default:
            break;
        }
      }
    }
    if (h.reset || h.ops.length > 0) this.rowStates = {};
    for (const name of h.resnapshot) delete this.rowStates[name];
    this.schema = applySchemaOps(this.schema, h.ops);
    this.ref = h.profile ? { profileId: h.profile.id, version: h.profile.version } : null;
    this.installationId = h.installationId;
    this.cursor = h.cursor;
    this.token = h.token;
    this.pending = h.tables;
    this.hashes = Object.fromEntries(Object.entries(h.tables).filter(([name]) => !h.resnapshot.includes(name)));
  }

  async handshake(): Promise<HandshakeResult> {
    const h = await this.requestHandshake();
    this.token = h.token;
    await this.pushAll();
    this.applyHandshake(h);
    return h;
  }

  /** Sends one batch (the one in flight again, or the next from the outbox) and stores its results. */
  async pushBatch({ dropResponse = false } = {}): Promise<PushResult | null> {
    if (!this.sending) {
      if (this.outbox.length === 0) return null;
      // Moving changes from the outbox to the batch is one local transaction.
      this.sending = { batchId: randomUUID(), schema: this.ref!, changes: this.outbox.splice(0, this.batchSize) };
    }
    const batch = this.sending;
    const res = await this.call<PushResult>('/sync/v1/push', { token: this.token, clientTime: this.now(), ...batch });
    if (dropResponse) return res;
    this.pushes.push(res);
    // One local transaction: the results, and the batch is done.
    this.sending = null;
    res.results.forEach((r, i) => {
      const c = batch.changes[i]!;
      // The app changed which rows the table holds, or the server does.
      if (c.op !== 'update' || r.row === null) delete this.rowStates[c.table];
      const sentRow = c.op === 'insert' ? c.row : c.key;
      let key = this.keyOf(c.table, sentRow);
      if (r.key) {
        // The server gave the row its key: the local row and the unsent changes move to it.
        const temp = key;
        const rows = this.rowsOf(this.data, c.table);
        const row = rows.get(temp);
        rows.delete(temp);
        key = this.keyOf(c.table, { ...sentRow, ...r.key });
        if (row) rows.set(key, { ...row, ...r.key });
        for (const o of this.outbox) {
          if (o.table !== c.table) continue;
          if (o.op === 'insert' && this.keyOf(c.table, o.row) === temp) Object.assign(o.row, r.key);
          if (o.op !== 'insert' && this.keyOf(c.table, o.key) === temp) Object.assign(o.key, r.key);
        }
      }
      if (r.row === undefined) return;
      if (r.row === null) this.forget(c.table, key);
      else this.receive(c.table, r.row);
    });
    return res;
  }

  async pushAll() {
    while (this.sending || this.outbox.length > 0) await this.pushBatch();
  }

  /** Loads a table completely, removes the rows it did not get (unless changed locally), then keeps its hash. */
  async snapshot(table: string, { pages = Infinity } = {}): Promise<boolean> {
    const seen = new Set<string>();
    let after: string | null = null;
    for (let page = 0; page < pages; page++) {
      const res: SnapshotResult = await this.call<SnapshotResult>('/sync/v1/snapshot', { token: this.token, table, after, limit: this.pageSize });
      for (const row of res.rows) {
        this.receive(table, row);
        seen.add(this.keyOf(table, row));
      }
      after = res.next;
      if (after === null) {
        for (const key of [...this.rowsOf(this.data, table).keys()]) if (!seen.has(key)) this.forget(table, key);
        for (const key of [...this.rowsOf(this.server, table).keys()]) if (!seen.has(key)) this.server.get(table)!.delete(key);
        this.hashes[table] = this.pending[table]!;
        return true;
      }
    }
    return false;
  }

  /** One page of changes, stored with its cursor. */
  async pullPage(): Promise<PullResult> {
    const res = await this.call<PullResult>('/sync/v1/pull', { token: this.token, cursor: this.cursor, limit: this.pageSize });
    for (const change of res.changes) {
      // A row comes or goes: the table's state is no longer known.
      const held = this.data.get(change.table)?.has(this.keyOf(change.table, change.op === 'upsert' ? change.row : change.key)) ?? false;
      if (held !== (change.op === 'upsert')) delete this.rowStates[change.table];
      if (change.op === 'upsert') this.receive(change.table, change.row);
      else this.forget(change.table, this.keyOf(change.table, change.key));
    }
    this.cursor = res.cursor;
    return res;
  }

  /** Corrects tables whose rows depend on more than the row itself; returns those that had to be looked at. */
  async verify(tables: string[]): Promise<string[]> {
    const { changed } = await this.call<CheckRowsResult>('/sync/v1/check', { token: this.token, tables: Object.fromEntries(tables.map((t) => [t, this.rowStates[t] ?? null])) });
    for (const table of changed) await this.correctRows(table);
    return changed;
  }

  /** Gets the keys of all rows the table must hold, removes the other rows and loads the missing ones. */
  private async correctRows(table: string) {
    const pages: KeysPage[] = [];
    let next: string | null = null;
    let state: string | null = null;
    do {
      const res: KeysResult = await this.call<KeysResult>('/sync/v1/keys', { token: this.token, table, after: next, state, limit: this.pageSize });
      pages.push(...res.pages);
      ({ next, state } = res);
    } while (next !== null);
    const wanted = new Set(pages.flatMap((p) => p.keys.map((k) => JSON.stringify(k))));
    const rows = this.rowsOf(this.data, table);
    delete this.rowStates[table];
    for (const key of [...rows.keys()]) if (!wanted.has(key)) this.forget(table, key);
    // Rows with a local delete not sent yet are missing on purpose.
    const missing = (p: KeysPage) => p.keys.some((k) => !rows.has(JSON.stringify(k)) && this.pendingColumns(table, JSON.stringify(k)) === null);
    for (const { after } of pages.filter(missing)) {
      const page = await this.call<SnapshotResult>('/sync/v1/snapshot', { token: this.token, table, after, limit: this.pageSize });
      for (const row of page.rows) this.receive(table, row);
    }
    if (rows.size === wanted.size && [...rows.keys()].every((k) => wanted.has(k))) this.rowStates[table] = state;
  }

  /** A whole sync: handshake, push, ops, snapshots, pulls, checking rows; again from the handshake when the server asks for it. */
  async sync(): Promise<HandshakeResult> {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const h = await this.handshake();
        for (const table of h.resnapshot) await this.snapshot(table);
        while ((await this.pullPage()).more);
        this.corrected = h.verify?.length && !this.oldClient ? await this.verify(h.verify) : [];
        return h;
      } catch (err) {
        if (!(err instanceof HandshakeRequired)) throw err;
      }
    }
    throw new Error('Handshake required again and again');
  }

  /** The device's rows by table, in key order, with only the given columns per table. */
  rows(columns?: Record<string, string[]>): Record<string, WireRow[]> {
    const out: Record<string, WireRow[]> = {};
    for (const [table, rows] of [...this.data.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const keep = columns?.[table];
      out[table] = [...rows.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([, row]) => (keep ? Object.fromEntries(keep.map((c) => [c, row[c] ?? null])) : row));
    }
    return out;
  }

  /** A row by key values. */
  row(table: string, key: WireRow): WireRow | undefined {
    return this.data.get(table)?.get(this.keyOf(table, key));
  }
}
