import { createHash, randomBytes } from 'node:crypto';
import { and, eq, lt, ne } from 'drizzle-orm';
import type { Db } from '../db';
import { admins, adminSessions, type AdminRow, type AdminSessionRow } from '../db/schema';

export const SESSION_COOKIE = 'sl_admin_sid';
const DAY = 24 * 60 * 60 * 1000;

const tokenId = (token: string) => createHash('sha256').update(token).digest('base64url');

export function createSession(db: Db, adminId: string, days: number, userAgent?: string) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + days * DAY);
  db.insert(adminSessions)
    .values({ id: tokenId(token), adminId, expiresAt, userAgent: userAgent?.slice(0, 256) })
    .run();
  return { token, expiresAt };
}

export interface ActiveSession {
  session: AdminSessionRow;
  admin: AdminRow;
  /** Set when the expiry was extended and the cookie should be re-sent. */
  renewedUntil?: Date;
}

/** Looks up a session by cookie token; extends it (sliding expiry) once half its lifetime is used. */
export function getSession(db: Db, token: string, days: number): ActiveSession | null {
  const id = tokenId(token);
  const row = db
    .select({ session: adminSessions, admin: admins })
    .from(adminSessions)
    .innerJoin(admins, eq(admins.id, adminSessions.adminId))
    .where(eq(adminSessions.id, id))
    .get();
  if (!row) return null;

  const now = Date.now();
  if (row.session.expiresAt.getTime() <= now) {
    db.delete(adminSessions).where(eq(adminSessions.id, id)).run();
    return null;
  }
  if (row.session.expiresAt.getTime() - now < (days * DAY) / 2) {
    const renewedUntil = new Date(now + days * DAY);
    db.update(adminSessions).set({ expiresAt: renewedUntil }).where(eq(adminSessions.id, id)).run();
    return { ...row, session: { ...row.session, expiresAt: renewedUntil }, renewedUntil };
  }
  return row;
}

export const deleteSession = (db: Db, token: string) => db.delete(adminSessions).where(eq(adminSessions.id, tokenId(token))).run();

/** Signs an admin out everywhere, optionally keeping the current session. */
export function deleteAdminSessions(db: Db, adminId: string, exceptToken?: string) {
  const where = exceptToken
    ? and(eq(adminSessions.adminId, adminId), ne(adminSessions.id, tokenId(exceptToken)))
    : eq(adminSessions.adminId, adminId);
  db.delete(adminSessions).where(where).run();
}

export const purgeExpiredSessions = (db: Db) => db.delete(adminSessions).where(lt(adminSessions.expiresAt, new Date())).run();
