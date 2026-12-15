import type { DeviceSchema, PushChange, SchemaOp, SchemaTable, WireRow, WireValue } from '@sync-link/protocol';

/**
 * Where a client keeps its data: one implementation per local database (SQLite in Node, SQLite in
 * Cordova, ...). The sync logic lives in `SyncClient`; a store only reads and writes. Values are
 * wire values (docs/protocol.md, "Values"); a store converts them to and from its database's types.
 */
export interface ClientStore {
  /**
   * Runs `fn` in one transaction of the local database: all of its writes are kept, or none when it
   * throws. The client never runs two at once.
   */
  transaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** A local change waiting to be sent. */
export interface OutboxEntry {
  /** Increasing: the order the changes were made in. */
  seq: number;
  /** The batch it is being sent in; null: not sent yet. */
  batchId: string | null;
  table: string;
  /** `rowId()` of the row's key. */
  rowId: string;
  change: PushChange;
}

export interface StoreTx {
  /** A value the client keeps for itself (JSON), or null. */
  getMeta<T>(key: string): Promise<T | null>;
  /** null removes it. */
  setMeta(key: string, value: unknown): Promise<void>;

  /**
   * Changes the database's tables by one schema operation. `before` and `after` are the whole
   * schema around it. Throwing makes the client start again from an empty schema.
   */
  applyOp(op: SchemaOp, before: DeviceSchema, after: DeviceSchema): Promise<void>;
  /** Drops these tables with their rows (they are the client's schema; missing ones are no error). */
  dropTables(tables: SchemaTable[]): Promise<void>;

  getRow(table: SchemaTable, key: WireRow): Promise<WireRow | null>;
  /** Inserts the row, or sets only the columns it has when its key exists. */
  putRow(table: SchemaTable, row: WireRow): Promise<void>;
  deleteRow(table: SchemaTable, key: WireRow): Promise<void>;
  /** The keys of all rows. */
  keys(table: SchemaTable): Promise<WireRow[]>;
  /** All rows, in key order. */
  rows(table: SchemaTable): Promise<WireRow[]>;
  /** Gives a row another key (`to` has every key column). */
  changeKey(table: SchemaTable, from: WireRow, to: WireRow): Promise<void>;
  /** Sets `column` to `to` in every row where it is `from` (references to a key that changed). */
  replaceValue(table: SchemaTable, column: string, from: WireValue, to: WireValue): Promise<void>;

  addOutbox(table: string, rowId: string, change: PushChange): Promise<void>;
  /** Entries, oldest first: of one row, of one batch, or all (limit: the first n). */
  outbox(filter: { table?: string; rowId?: string; batchId?: string; unsent?: boolean; limit?: number }): Promise<OutboxEntry[]>;
  updateOutbox(seq: number, rowId: string, change: PushChange): Promise<void>;
  deleteOutbox(seqs: number[]): Promise<void>;
  /** Puts the first `limit` unsent entries into the batch; returns how many. */
  assignBatch(batchId: string, limit: number): Promise<number>;
  outboxCount(): Promise<number>;
}

/** The identity of a row: its key values in key order, as JSON. */
export const rowId = (table: SchemaTable, row: WireRow): string => JSON.stringify(table.primaryKey.map((k) => row[k] ?? null));

export const keyOf = (table: SchemaTable, row: WireRow): WireRow => Object.fromEntries(table.primaryKey.map((k) => [k, row[k] ?? null]));
