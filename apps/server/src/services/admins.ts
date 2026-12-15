import { randomUUID } from 'node:crypto';
import { asc, count, eq, sql } from 'drizzle-orm';
import type { AdminDto, SetupInput } from '@sync-link/protocol';
import type { Db } from '../db';
import { admins, type AdminRow } from '../db/schema';
import { hashPassword } from '../auth/password';
import { conflict } from '../lib/errors';

export const countAdmins = (db: Db) => db.select({ n: count() }).from(admins).get()?.n ?? 0;

export const findAdminByUsername = (db: Db, username: string) =>
  db.select().from(admins).where(sql`lower(${admins.username}) = lower(${username})`).get();

export const toAdminDto = (a: AdminRow): AdminDto => ({ id: a.id, username: a.username, createdAt: a.createdAt.toISOString() });

/**
 * Creates the first admin. Refused once any admin exists, also when two setups race: the count
 * and the insert run in one transaction (SQLite serializes writers).
 */
export async function createFirstAdmin(db: Db, input: SetupInput): Promise<AdminRow> {
  const passwordHash = await hashPassword(input.password);
  return db.transaction((tx) => {
    if ((tx.select({ n: count() }).from(admins).get()?.n ?? 0) > 0) {
      throw conflict('The server is already set up; sign in instead', 'already_set_up');
    }
    return tx.insert(admins).values({ id: randomUUID(), username: input.username, passwordHash }).returning().get();
  }, { behavior: 'immediate' });
}

export async function setAdminPassword(db: Db, adminId: string, password: string) {
  const passwordHash = await hashPassword(password);
  db.update(admins).set({ passwordHash, updatedAt: new Date() }).where(eq(admins.id, adminId)).run();
}

/** The oldest admin account (the one created on the setup page). */
export const firstAdmin = (db: Db) => db.select().from(admins).orderBy(asc(admins.createdAt)).limit(1).get();
