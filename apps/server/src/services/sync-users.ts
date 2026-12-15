import { randomUUID } from 'node:crypto';
import { asc, count, eq, max, sql } from 'drizzle-orm';
import type { CreateSyncUserInput, SyncUserDto, UpdateSyncUserInput } from '@sync-link/protocol';
import { createSyncUserSchema } from '@sync-link/protocol';
import type { Db } from '../db';
import { devices, syncUsers, type SyncUserRow } from '../db/schema';
import { hashPassword } from '../auth/password';
import { badRequest, conflict, notFound } from '../lib/errors';
import { checkVariableValues } from './variables';
import { assertProfileExists } from './profiles';

const listQuery = (db: Db) =>
  db
    .select({ user: syncUsers, deviceCount: count(devices.id), lastSeenAt: max(devices.lastSeenAt) })
    .from(syncUsers)
    .leftJoin(devices, eq(devices.userId, syncUsers.id))
    .groupBy(syncUsers.id);

type ListRow = Awaited<ReturnType<ReturnType<typeof listQuery>['all']>>[number];

function toDto({ user, deviceCount, lastSeenAt }: ListRow): SyncUserDto {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    enabled: user.enabled,
    source: user.source,
    missingSince: user.missingSince?.toISOString() ?? null,
    variables: user.variables,
    profileId: user.profileId,
    deviceCount,
    // max() over a timestamp column comes back as the raw number.
    lastSeenAt: lastSeenAt === null ? null : new Date(Number(lastSeenAt)).toISOString(),
    createdAt: user.createdAt.toISOString(),
  };
}

export const listSyncUsers = (db: Db): SyncUserDto[] => listQuery(db).orderBy(asc(sql`lower(${syncUsers.username})`)).all().map(toDto);

export function getSyncUser(db: Db, id: string): SyncUserDto {
  const row = listQuery(db).where(eq(syncUsers.id, id)).get();
  if (!row) throw notFound('No such user', 'user_not_found');
  return toDto(row);
}

export const findSyncUserByUsername = (db: Db, username: string): SyncUserRow | undefined =>
  db.select().from(syncUsers).where(sql`lower(${syncUsers.username}) = lower(${username})`).get();

function assertUsernameFree(db: Db, username: string, exceptId?: string) {
  const existing = findSyncUserByUsername(db, username);
  if (existing && existing.id !== exceptId) throw conflict(`The username "${username}" is taken`, 'username_taken');
}

export async function createSyncUser(db: Db, input: CreateSyncUserInput): Promise<SyncUserDto> {
  const data = createSyncUserSchema.parse(input);
  assertUsernameFree(db, data.username);
  const variables = checkVariableValues(db, data.variables);
  if (data.profileId) assertProfileExists(db, data.profileId);
  const passwordHash = await hashPassword(data.password);
  const id = randomUUID();
  db.insert(syncUsers)
    .values({ id, username: data.username, displayName: data.displayName, passwordHash, enabled: data.enabled, variables, profileId: data.profileId })
    .run();
  return getSyncUser(db, id);
}

export async function updateSyncUser(db: Db, id: string, input: UpdateSyncUserInput): Promise<SyncUserDto> {
  const current = getSyncUser(db, id);
  if (current.source === 'external') {
    const fromSource = (['username', 'displayName', 'password', 'enabled', 'variables'] as const).filter((k) => input[k] !== undefined);
    if (fromSource.length > 0) {
      throw badRequest(`This user comes from the user source: ${fromSource.join(', ')} can only be changed there`, 'external_user', { fields: fromSource });
    }
  }
  if (input.username !== undefined) assertUsernameFree(db, input.username, id);
  const variables = input.variables === undefined ? undefined : checkVariableValues(db, input.variables);
  if (input.profileId) assertProfileExists(db, input.profileId);
  const passwordHash = input.password === undefined ? undefined : await hashPassword(input.password);
  db.update(syncUsers)
    .set({
      ...(input.username !== undefined && { username: input.username }),
      ...(input.displayName !== undefined && { displayName: input.displayName }),
      ...(input.enabled !== undefined && { enabled: input.enabled }),
      ...(variables !== undefined && { variables }),
      ...(input.profileId !== undefined && { profileId: input.profileId }),
      ...(passwordHash !== undefined && { passwordHash }),
      updatedAt: new Date(),
    })
    .where(eq(syncUsers.id, id))
    .run();
  return getSyncUser(db, id);
}

/**
 * Deletes the user and, with them, their devices (their tokens stop working at once). An external
 * user the source still returns comes back with the next refresh (without devices).
 */
export function deleteSyncUser(db: Db, id: string) {
  const { changes } = db.delete(syncUsers).where(eq(syncUsers.id, id)).run();
  if (changes === 0) throw notFound('No such user', 'user_not_found');
}
