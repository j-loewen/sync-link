import type { DeviceSchema, PushChange, SchemaOp, SchemaTable, WireRow, WireValue } from '@sync-link/protocol';
import { keyOf, rowId, type ClientStore, type OutboxEntry, type StoreTx } from './store';

interface State {
  meta: Record<string, unknown>;
  /** table → rowId → row */
  tables: Record<string, Record<string, WireRow>>;
  outbox: OutboxEntry[];
  seq: number;
}

/**
 * A store that keeps everything in memory: for tests, and the reference for writing a store for
 * another database. A transaction works on a copy that replaces the state when it succeeds.
 */
export class MemoryStore implements ClientStore {
  private state: State = { meta: {}, tables: {}, outbox: [], seq: 0 };

  async transaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T> {
    const work = structuredClone(this.state);
    const result = await fn(new MemoryTx(work));
    this.state = work;
    return result;
  }

  async close(): Promise<void> {}
}

class MemoryTx implements StoreTx {
  constructor(private readonly s: State) {}

  async getMeta<T>(key: string): Promise<T | null> {
    return key in this.s.meta ? (structuredClone(this.s.meta[key]) as T) : null;
  }

  async setMeta(key: string, value: unknown): Promise<void> {
    if (value === null || value === undefined) delete this.s.meta[key];
    else this.s.meta[key] = structuredClone(value);
  }

  async applyOp(op: SchemaOp, before: DeviceSchema, _after: DeviceSchema): Promise<void> {
    const rows = (name: string) => this.s.tables[name] ?? {};
    switch (op.op) {
      case 'createTable':
        this.s.tables[op.table.name] = {};
        break;
      case 'dropTable':
        delete this.s.tables[op.table];
        break;
      case 'renameTable':
        this.s.tables[op.to] = rows(op.table);
        delete this.s.tables[op.table];
        break;
      case 'addColumn':
        for (const row of Object.values(rows(op.table))) row[op.column.name] = null;
        break;
      case 'dropColumn':
        for (const row of Object.values(rows(op.table))) delete row[op.column];
        break;
      case 'renameColumn': {
        // Row ids are made of key values, not names: they stay.
        for (const row of Object.values(rows(op.table))) {
          row[op.to] = row[op.column] ?? null;
          delete row[op.column];
        }
        break;
      }
      case 'alterTable':
      case 'alterColumn':
        break;
      default:
        throw new Error(`Unknown schema operation ${(op as { op: string }).op}`);
    }
    void before;
  }

  async dropTables(tables: SchemaTable[]): Promise<void> {
    for (const t of tables) delete this.s.tables[t.name];
  }

  private rowsOf(t: SchemaTable): Record<string, WireRow> {
    return (this.s.tables[t.name] ??= {});
  }

  async getRow(t: SchemaTable, key: WireRow): Promise<WireRow | null> {
    const row = this.rowsOf(t)[rowId(t, key)];
    return row ? { ...row } : null;
  }

  async putRow(t: SchemaTable, row: WireRow): Promise<void> {
    const rows = this.rowsOf(t);
    const id = rowId(t, row);
    const existing = rows[id] ?? Object.fromEntries(t.columns.map((c) => [c.name, null]));
    rows[id] = { ...existing, ...row };
  }

  async deleteRow(t: SchemaTable, key: WireRow): Promise<void> {
    delete this.rowsOf(t)[rowId(t, key)];
  }

  async keys(t: SchemaTable): Promise<WireRow[]> {
    return Object.values(this.rowsOf(t)).map((r) => keyOf(t, r));
  }

  async rows(t: SchemaTable): Promise<WireRow[]> {
    return Object.entries(this.rowsOf(t))
      .sort(([a], [b]) => compareIds(a, b))
      .map(([, r]) => ({ ...r }));
  }

  async changeKey(t: SchemaTable, from: WireRow, to: WireRow): Promise<void> {
    const rows = this.rowsOf(t);
    const row = rows[rowId(t, from)];
    if (!row) return;
    delete rows[rowId(t, from)];
    rows[rowId(t, to)] = { ...row, ...to };
  }

  async replaceValue(t: SchemaTable, column: string, from: WireValue, to: WireValue): Promise<void> {
    for (const row of Object.values(this.rowsOf(t))) if (row[column] === from) row[column] = to;
  }

  async addOutbox(table: string, id: string, change: PushChange): Promise<void> {
    this.s.outbox.push({ seq: ++this.s.seq, batchId: null, table, rowId: id, change: structuredClone(change) });
  }

  async outbox(f: { table?: string; rowId?: string; batchId?: string; unsent?: boolean; limit?: number }): Promise<OutboxEntry[]> {
    const found = this.s.outbox.filter(
      (e) =>
        (f.table === undefined || e.table === f.table) &&
        (f.rowId === undefined || e.rowId === f.rowId) &&
        (f.batchId === undefined || e.batchId === f.batchId) &&
        (!f.unsent || e.batchId === null),
    );
    return structuredClone(found.slice(0, f.limit ?? found.length));
  }

  async updateOutbox(seq: number, id: string, change: PushChange): Promise<void> {
    const e = this.s.outbox.find((o) => o.seq === seq);
    if (e) Object.assign(e, { rowId: id, change: structuredClone(change) });
  }

  async deleteOutbox(seqs: number[]): Promise<void> {
    const drop = new Set(seqs);
    this.s.outbox = this.s.outbox.filter((e) => !drop.has(e.seq));
  }

  async assignBatch(batchId: string, limit: number): Promise<number> {
    const entries = this.s.outbox.filter((e) => e.batchId === null).slice(0, limit);
    for (const e of entries) e.batchId = batchId;
    return entries.length;
  }

  async outboxCount(): Promise<number> {
    return this.s.outbox.length;
  }
}

/** Key order: numbers by value, everything else as text. */
function compareIds(a: string, b: string): number {
  const x = JSON.parse(a) as WireValue[];
  const y = JSON.parse(b) as WireValue[];
  for (let i = 0; i < x.length; i++) {
    const p = x[i] ?? null;
    const q = y[i] ?? null;
    if (p === q) continue;
    if (typeof p === 'number' && typeof q === 'number') return p - q;
    return String(p) < String(q) ? -1 : 1;
  }
  return 0;
}
