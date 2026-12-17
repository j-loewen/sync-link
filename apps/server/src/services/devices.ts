import { randomUUID } from 'node:crypto';
import { and, desc, eq, isNotNull, sql } from 'drizzle-orm';
import type { DeviceDto, SyncLogEntryDto, UpdateDeviceInput } from '@sync-link/protocol';
import type { Db } from '../db';
import { devices, profiles, syncUsers, type DeviceRow, type SyncUserRow } from '../db/schema';
import { forbidden, notFound, unauthorized } from '../lib/errors';
import { hashToken, newToken } from '../lib/tokens';
import { lastErrors } from './sync-log';

const listQuery = (db: Db) =>
  db
    .select({ device: devices, username: syncUsers.username, profileName: profiles.name })
    .from(devices)
    .innerJoin(syncUsers, eq(syncUsers.id, devices.userId))
    .leftJoin(profiles, eq(profiles.id, devices.syncedProfileId));

type ListRow = { device: DeviceRow; username: string; profileName: string | null };

/** What the device list adds to the stored devices: live connections and the latest failures. */
export interface DeviceStatus {
  online: ReadonlySet<string>;
  lastErrors: ReadonlyMap<string, SyncLogEntryDto>;
}

function toDto({ device: d, username, profileName }: ListRow, status: DeviceStatus): DeviceDto {
  const error = status.lastErrors.get(d.id);
  return {
    id: d.id,
    userId: d.userId,
    username,
    clientId: d.clientId,
    name: d.name,
    platform: d.platform,
    clientVersion: d.clientVersion,
    blocked: d.blocked,
    createdAt: d.createdAt.toISOString(),
    lastSeenAt: d.lastSeenAt?.toISOString() ?? null,
    lastIp: d.lastIp,
    synced: d.syncedProfileId !== null && d.syncedVersion !== null ? { profileId: d.syncedProfileId, profileName, version: d.syncedVersion } : null,
    lastSyncAt: d.lastSyncAt?.toISOString() ?? null,
    online: status.online.has(d.id),
    lastError: error ? { at: error.at, kind: error.kind, code: error.code, message: error.message } : null,
  };
}

function withStatus(db: Db, rows: ListRow[], online: ReadonlySet<string>): DeviceDto[] {
  const status = { online, lastErrors: lastErrors(db, rows.map((r) => r.device.id)) };
  return rows.map((r) => toDto(r, status));
}

/** The devices that synchronized last, newest first. */
export function recentlySynced(db: Db, online: ReadonlySet<string>, limit: number): DeviceDto[] {
  const rows = listQuery(db).where(isNotNull(devices.lastSyncAt)).orderBy(desc(devices.lastSyncAt)).limit(limit).all();
  return withStatus(db, rows, online);
}

/** All devices, or those of one user; most recently seen first. `online`: devices connected live. */
export function listDevices(db: Db, userId: string | undefined, online: ReadonlySet<string>): DeviceDto[] {
  const q = listQuery(db);
  const rows = (userId ? q.where(eq(devices.userId, userId)) : q)
    .orderBy(sql`${devices.lastSeenAt} is null`, desc(devices.lastSeenAt), desc(devices.createdAt))
    .all();
  return withStatus(db, rows, online);
}

function getDevice(db: Db, id: string, online: ReadonlySet<string>): DeviceDto {
  const row = listQuery(db).where(eq(devices.id, id)).get();
  if (!row) throw notFound('No such device', 'device_not_found');
  return withStatus(db, [row], online)[0]!;
}

export function updateDevice(db: Db, id: string, input: UpdateDeviceInput, online: ReadonlySet<string>): DeviceDto {
  getDevice(db, id, online);
  db.update(devices)
    .set({ ...(input.blocked !== undefined && { blocked: input.blocked }), ...(input.name !== undefined && { name: input.name }) })
    .where(eq(devices.id, id))
    .run();
  return getDevice(db, id, online);
}

/** Revokes a device: its token stops working; it can sign in again (unlike a blocked one, which stays). */
export function deleteDevice(db: Db, id: string) {
  const { changes } = db.delete(devices).where(eq(devices.id, id)).run();
  if (changes === 0) throw notFound('No such device', 'device_not_found');
}

export interface DeviceSignIn {
  clientId: string;
  name: string;
  platform: string;
  clientVersion: string;
  ip: string;
}

/**
 * Registers a device of a user who signed in, or gives a known one a new token (the old one stops
 * working). Refused for blocked devices.
 */
export function signInDevice(db: Db, user: SyncUserRow, info: DeviceSignIn): { token: string; device: DeviceRow } {
  const token = newToken();
  const tokenHash = hashToken(token);
  const now = new Date();
  const details = { name: info.name, platform: info.platform, clientVersion: info.clientVersion, tokenHash, lastSeenAt: now, lastIp: info.ip };
  const device = db.transaction((tx) => {
    const existing = tx
      .select()
      .from(devices)
      .where(and(eq(devices.userId, user.id), eq(devices.clientId, info.clientId)))
      .get();
    if (existing?.blocked) throw forbidden('This device is blocked', 'device_blocked');
    if (existing) return tx.update(devices).set(details).where(eq(devices.id, existing.id)).returning().get();
    return tx.insert(devices).values({ id: randomUUID(), userId: user.id, clientId: info.clientId, ...details }).returning().get();
  });
  return { token, device };
}

export interface AuthenticatedDevice {
  device: DeviceRow;
  user: SyncUserRow;
}

/** How often "last seen" is written at most (it is checked on every request). */
const LAST_SEEN_INTERVAL_MS = 60_000;

/** The device a token (by its hash) belongs to; throws 401/403 when it may not sync. Changes nothing. */
export function deviceByTokenHash(db: Db, tokenHash: string): AuthenticatedDevice {
  const row = db
    .select({ device: devices, user: syncUsers })
    .from(devices)
    .innerJoin(syncUsers, eq(syncUsers.id, devices.userId))
    .where(eq(devices.tokenHash, tokenHash))
    .get();
  if (!row) throw unauthorized('Unknown or revoked device token; sign in again', 'invalid_token');
  if (row.device.blocked) throw forbidden('This device is blocked', 'device_blocked');
  if (!row.user.enabled) throw forbidden('This user is disabled', 'user_disabled');
  return row;
}

/** The device a token belongs to; throws 401/403 when it may not sync. Notes when it was last seen. */
export function authenticateDevice(db: Db, token: string, ip: string): AuthenticatedDevice {
  const row = deviceByTokenHash(db, hashToken(token));
  const now = Date.now();
  if (!row.device.lastSeenAt || now - row.device.lastSeenAt.getTime() > LAST_SEEN_INTERVAL_MS || row.device.lastIp !== ip) {
    db.update(devices).set({ lastSeenAt: new Date(now), lastIp: ip }).where(eq(devices.id, row.device.id)).run();
  }
  return row;
}
