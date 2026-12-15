import { z } from 'zod';
import type { SchemaOp } from './schema';

/**
 * Device protocol: getting data (sync port, /sync/v1). See docs/protocol.md for the order of
 * requests and what a client must store when. Every change is sent as the row's current state,
 * so receiving one twice is harmless; the cursor rules make sure none is skipped.
 */

/** A value on the wire, by logical type: see docs/protocol.md ("Values"). */
export type WireValue = string | number | boolean | null;
/** A row or a key by device column names. */
export type WireRow = Record<string, WireValue>;

/** The published profile version a device has. */
export const schemaRefSchema = z.object({ profileId: z.string().min(1), version: z.number().int().positive() });
export type SchemaRef = z.infer<typeof schemaRefSchema>;

/** POST /sync/v1/handshake */
export const handshakeSchema = z.object({
  protocolVersion: z.number().int(),
  /** Null: the device has no synchronized tables (new, or after a reset). */
  schema: schemaRefSchema.nullable().default(null),
  /** As the last handshake answered it. */
  installationId: z.string().nullable().default(null),
  /** Changes up to here are on the device; null: none yet. */
  cursor: z.number().int().nonnegative().nullable().default(null),
  /** For each table whose snapshot is complete: the hash the handshake gave for it. */
  tables: z.record(z.string(), z.string()).default({}),
});
export type HandshakeInput = z.input<typeof handshakeSchema>;

export interface HandshakeResult {
  serverTime: string;
  /** Null: the user has no published profile; the device keeps no synchronized tables. */
  profile: { id: string; name: string; version: number } | null;
  /** Drop every synchronized table first, then apply `ops` to an empty database. */
  reset: boolean;
  ops: SchemaOp[];
  /** Tables (names after the ops) to load completely with /snapshot before pulling. */
  resnapshot: string[];
  /** Every table the device gets, with the hash to keep once its snapshot is complete. */
  tables: Record<string, string>;
  installationId: string | null;
  /** Continue pulling after this. */
  cursor: number;
  /** Sent with /snapshot and /pull: proves they belong to this handshake. */
  token: string;
}

/** POST /sync/v1/snapshot: a table's rows in key order. */
export const snapshotSchema = z.object({
  token: z.string().min(1),
  table: z.string().min(1),
  /** `next` of the previous page; null for the first page. */
  after: z.string().min(1).max(10_000).nullable().default(null),
  limit: z.number().int().min(1).max(5000).default(500),
});
export type SnapshotInput = z.input<typeof snapshotSchema>;

export interface SnapshotResult {
  rows: WireRow[];
  /**
   * Pass as `after` for the next page; null: this was the last page. Opaque: it holds the last
   * key exactly as the database has it (wire values may be normalized, e.g. lower-case guids).
   */
  next: string | null;
}

/** POST /sync/v1/pull: changes after the cursor. */
export const pullSchema = z.object({
  token: z.string().min(1),
  cursor: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(5000).default(500),
});
export type PullInput = z.input<typeof pullSchema>;

export type WireChange = { table: string; op: 'upsert'; row: WireRow } | { table: string; op: 'delete'; key: WireRow };

export interface PullResult {
  changes: WireChange[];
  /** Store it with the changes (in one local transaction) and pass it next time. */
  cursor: number;
  /** More changes are waiting: pull again. */
  more: boolean;
}
