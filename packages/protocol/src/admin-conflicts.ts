import { z } from 'zod';
import type { WireRow, WireValue } from './sync-data';

/**
 * Admin API: conflicts of tables or columns with the policy "Decide manually". The row keeps the
 * server's value until the admin decides; the device's value is kept here.
 */
export interface ConflictDto {
  id: string;
  createdAt: string;
  /** Null while open. */
  resolvedAt: string | null;
  resolution: 'server' | 'device' | null;
  /** `update`: both changed a column; `delete`: the device deleted a row the server changed. */
  kind: 'update' | 'delete';
  table: { schema: string | null; name: string };
  /** Server column names → values. */
  key: WireRow;
  /** Server column; null for `delete`. */
  column: string | null;
  /** The value when the device last got the row. */
  baseValue: WireValue;
  /** The server's value at the time of the conflict (it stayed). */
  serverValue: WireValue;
  /** What the device wanted (for `delete`: null). */
  deviceValue: WireValue;
  user: { id: string; username: string } | null;
  device: { id: string; name: string } | null;
  /** Profile table name on devices. */
  deviceTable: string;
}

export const conflictListSchema = z.object({ state: z.enum(['open', 'resolved']).default('open') });

/** POST /api/conflicts/:id/resolve */
export const resolveConflictSchema = z.object({ use: z.enum(['server', 'device']) });
export type ResolveConflictInput = z.infer<typeof resolveConflictSchema>;
