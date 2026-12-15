import { applySchemaOps } from '@sync-link/core';
import type { DeviceSchema, HandshakeResult, PullResult, SchemaRef, SnapshotResult, WireRow } from '@sync-link/protocol';
import type { deviceClient } from './helpers';

export class HandshakeRequired extends Error {}

/**
 * A scripted device that follows the client contract of docs/protocol.md ("Getting data") with
 * its tables in memory. Every "local transaction" of the contract is one synchronous step here,
 * so stopping between two awaits is what an app crash or a lost connection does to a real client.
 */
export class FakeDevice {
  schema: DeviceSchema = { tables: [] };
  ref: SchemaRef | null = null;
  installationId: string | null = null;
  cursor: number | null = null;
  /** Hashes of tables whose snapshot is complete. */
  hashes: Record<string, string> = {};
  /** table → key (JSON of the key values) → row */
  data = new Map<string, Map<string, WireRow>>();
  /** From the last handshake. */
  token = '';
  pending: Record<string, string> = {};
  handshakes: HandshakeResult[] = [];

  constructor(
    readonly http: ReturnType<typeof deviceClient>,
    readonly pageSize = 500,
  ) {}

  private async call<T>(url: string, body: unknown): Promise<T> {
    const res = await this.http.post(url, body);
    if (res.statusCode === 409 && (res.json() as { error: string }).error === 'handshake_required') throw new HandshakeRequired();
    if (res.statusCode !== 200) throw new Error(`${url}: ${res.statusCode} ${res.body}`);
    return res.json() as T;
  }

  /** Handshake and its local transaction: ops, schema, installation, cursor, hashes. */
  async handshake(): Promise<HandshakeResult> {
    const h = await this.call<HandshakeResult>('/sync/v1/handshake', {
      protocolVersion: 1,
      schema: this.ref,
      installationId: this.installationId,
      cursor: this.cursor,
      tables: this.hashes,
    });
    this.handshakes.push(h);
    if (h.reset) {
      this.schema = { tables: [] };
      this.data.clear();
    }
    for (const op of h.ops) {
      switch (op.op) {
        case 'createTable':
          this.data.set(op.table.name, new Map());
          break;
        case 'dropTable':
          this.data.delete(op.table);
          break;
        case 'renameTable':
          this.data.set(op.to, this.data.get(op.table)!);
          this.data.delete(op.table);
          break;
        case 'addColumn':
          for (const row of this.data.get(op.table)!.values()) row[op.column.name] = null;
          break;
        case 'dropColumn':
          for (const row of this.data.get(op.table)!.values()) delete row[op.column];
          break;
        case 'renameColumn':
          for (const row of this.data.get(op.table)!.values()) {
            row[op.to] = row[op.column] ?? null;
            delete row[op.column];
          }
          break;
        default:
          break;
      }
    }
    this.schema = applySchemaOps(this.schema, h.ops);
    this.ref = h.profile ? { profileId: h.profile.id, version: h.profile.version } : null;
    this.installationId = h.installationId;
    this.cursor = h.cursor;
    this.token = h.token;
    this.pending = h.tables;
    this.hashes = Object.fromEntries(Object.entries(h.tables).filter(([name]) => !h.resnapshot.includes(name)));
    return h;
  }

  private key(table: string, row: WireRow): string {
    const t = this.schema.tables.find((s) => s.name === table);
    if (!t) throw new Error(`No table ${table} on the device`);
    return JSON.stringify(t.primaryKey.map((k) => row[k]));
  }

  private upsert(table: string, row: WireRow) {
    const rows = this.data.get(table)!;
    const key = this.key(table, row);
    rows.set(key, { ...rows.get(key), ...row });
    return key;
  }

  /** Loads a table completely, removes the rows it did not get, then keeps its hash. */
  async snapshot(table: string, { pages = Infinity } = {}): Promise<boolean> {
    const seen = new Set<string>();
    let after: string | null = null;
    for (let page = 0; page < pages; page++) {
      const res: SnapshotResult = await this.call<SnapshotResult>('/sync/v1/snapshot', { token: this.token, table, after, limit: this.pageSize });
      for (const row of res.rows) seen.add(this.upsert(table, row));
      after = res.next;
      if (after === null) {
        const rows = this.data.get(table)!;
        for (const key of [...rows.keys()]) if (!seen.has(key)) rows.delete(key);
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
      if (change.op === 'upsert') this.upsert(change.table, change.row);
      else this.data.get(change.table)!.delete(this.key(change.table, change.key));
    }
    this.cursor = res.cursor;
    return res;
  }

  /** A whole sync: handshake, snapshots, pulls; again from the handshake when the server asks for it. */
  async sync(): Promise<HandshakeResult> {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const h = await this.handshake();
        for (const table of h.resnapshot) await this.snapshot(table);
        while ((await this.pullPage()).more);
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
}
