import { randomUUID } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { DeviceDto, UpdateDeviceInput } from '@sync-link/protocol';
import type { Db } from '../db';
import { devices, profiles, syncUsers, type DeviceRow, type SyncUserRow } from '../db/schema';
import { forbidden, notFound, unauthorized } from '../lib/errors';
import { hashToken, newToken } from '../lib/tokens';

const listQuery = (db: Db) =>
  db
    .select({ device: devices, username: syncUsers.username, profileName: profiles.name })
    .from(devices)
    .innerJoin(syncUsers, eq(syncUsers.id, devices.userId))
    .leftJoin(profiles, eq(profiles.id, devices.syncedProfileId));

function toDto({ device: d, username, profileName }: { device: DeviceRow; username: string; profileName: string | null }): DeviceDto {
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
  };
}

/** All devices, or those of one user; most recently seen first. */
export function listDevices(db: Db, userId?: string): DeviceDto[] {
  const q = listQuery(db);
  return (userId ? q.where(eq(devices.userId, userId)) : q)
    .orderBy(sql`${devices.lastSeenAt} is null`, desc(devices.lastSeenAt), desc(devices.createdAt))
    .all()
    .map(toDto);
}

function getDevice(db: Db, id: string): DeviceDto {
  const row = listQuery(db).where(eq(devices.id, id)).get();
  if (!row) throw notFound('No such device', 'device_not_found');
  return toDto(row);
}

export function updateDevice(db: Db, id: string, input: UpdateDeviceInput): DeviceDto {
  getDevice(db, id);
  db.update(devices)
    .set({ ...(input.blocked !== undefined && { blocked: input.blocked }), ...(input.name !== undefined && { name: input.name }) })
    .where(eq(devices.id, id))
    .run();
  return getDevice(db, id);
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
