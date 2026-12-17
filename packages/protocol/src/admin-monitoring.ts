import { z } from 'zod';
import type { DatabaseStatus } from './admin-database';
import type { DeviceDto } from './admin-users';

/** Admin API: the sync log, the dashboard and pruning (monitoring). */

/** What a device did; one entry per request of the device protocol that is worth keeping. */
export const SYNC_LOG_KINDS = ['sign_in', 'sign_out', 'handshake', 'snapshot', 'pull', 'push', 'other'] as const;
export type SyncLogKind = (typeof SYNC_LOG_KINDS)[number];

/** Numbers of an entry, by kind. */
export interface SyncLogDetails {
  /** handshake: the profile version the device is moved to. */
  profileVersion?: number;
  /** handshake: tables the device loads again; reset: it drops everything first. */
  resnapshot?: string[];
  reset?: boolean;
  /** snapshot: the table (logged once its last page was sent). */
  table?: string;
  /** pull: changes sent (pulls without changes are not logged). */
  changes?: number;
  /** push */
  applied?: number;
  conflicts?: number;
  rejected?: number;
  replayed?: boolean;
  /** sign_in */
  platform?: string;
  clientVersion?: string;
}

export interface SyncLogEntryDto {
  id: number;
  at: string;
  kind: SyncLogKind;
  ok: boolean;
  /** HTTP status of the answer. */
  status: number;
  /** Error code (failed requests). */
  code: string | null;
  message: string | null;
  /** Null when the request could not be tied to a device (bad token, failed sign-in). */
  deviceId: string | null;
  deviceName: string;
  userId: string | null;
  /** The user's name, or what was typed at a failed sign-in. */
  username: string;
  ip: string;
  durationMs: number;
  details: SyncLogDetails | null;
}

/** GET /api/sync-log: newest first; pass `next` as `before` for older entries. */
export const syncLogQuerySchema = z.object({
  deviceId: z.string().max(100).optional(),
  userId: z.string().max(100).optional(),
  errors: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  kind: z.enum(SYNC_LOG_KINDS).optional(),
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export interface SyncLogPage {
  entries: SyncLogEntryDto[];
  next: number | null;
}

/** POST /api/tracking/prune and the dashboard. */
export interface PruneResult {
  at: string;
  ok: boolean;
  error: string | null;
  /** Recorded deletes up to this version were removed. */
  upTo: number | null;
  removed: number;
  /** Devices that held pruning back (the oldest cursor). */
  oldestDevice: { id: string; name: string; username: string; cursor: number } | null;
}

/** A current problem the dashboard lists (the web UI words them from `kind` and the values). */
export type DashboardProblem =
  | { kind: 'database'; state: DatabaseStatus['state']; error: string | null }
  | { kind: 'tracking'; tables: number }
  | { kind: 'user_source'; error: string | null }
  | { kind: 'conflicts'; count: number }
  | { kind: 'device_errors'; devices: number; errors: number };

/** A profile users have, and how many of their devices run its latest published version. */
export interface DashboardProfile {
  id: string;
  name: string;
  /** Latest published version; null: not published yet. */
  version: number | null;
  /** Devices of its users (blocked ones not counted). */
  devices: number;
  /** Of those, devices whose last handshake moved them to the latest version. */
  upToDate: number;
}

/** The target database at a glance. */
export interface DashboardDatabase {
  state: DatabaseStatus['state'];
  type: DatabaseStatus['type'];
  error: string | null;
  /** Null while the database cannot be read. */
  tracking: {
    /** Tables tracked without problems, and tracked ones that need a repair. */
    tables: number;
    broken: number;
    /** The change counter (null before tracking was installed). */
    version: number | null;
    /** Latest recorded change of any table. */
    lastChangeAt: string | null;
  } | null;
}

/** GET /api/dashboard */
export interface DashboardDto {
  devices: { total: number; online: number; syncedToday: number; blocked: number };
  users: { total: number; disabled: number };
  /** Entries of the sync log in the last 24 hours; errors: every failed request, failedSignIns among them. */
  last24h: { syncs: number; pushes: number; changesPulled: number; errors: number; failedSignIns: number };
  problems: DashboardProblem[];
  lastPrune: PruneResult | null;
  /** Conflicts waiting for the admin's decision. */
  conflicts: number;
  /** The devices that synchronized last, newest first (a few). */
  recentSyncs: DeviceDto[];
  /** The latest failed device requests, newest first (a few). */
  recentErrors: SyncLogEntryDto[];
  /** Profiles with users, by name. */
  profiles: DashboardProfile[];
  database: DashboardDatabase;
}
