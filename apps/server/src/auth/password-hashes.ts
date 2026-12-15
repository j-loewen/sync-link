import { createHash, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { PasswordHashKind } from '@sync-link/protocol';
import { verifyPassword } from './password';

/**
 * Password hashes of sync users. Local users have sync-link's own argon2id hashes; external users
 * (the user source) have whatever the other application stores:
 *
 * - argon2 (`$argon2id$...`, `$argon2i$...`, `$argon2d$...`)
 * - bcrypt (`$2a$`, `$2b$`, `$2y$`)
 * - sha256 as 64 hex digits, of the password or, with a `password_salt` column, of salt + password.
 *   Salted ones are stored as `sha256:<salt base64url>:<hex>`.
 */

const SHA256_HEX = /^[0-9a-f]{64}$/i;
const SALTED = /^sha256:([A-Za-z0-9_-]*):([0-9a-f]{64})$/i;

export function hashKind(hash: string): PasswordHashKind | null {
  if (/^\$argon2(id|i|d)\$/.test(hash)) return 'argon2';
  if (/^\$2[aby]\$\d\d\$/.test(hash)) return 'bcrypt';
  if (SHA256_HEX.test(hash) || SALTED.test(hash)) return 'sha256';
  return null;
}

/** The form stored for a hash from the source; null when it is no known kind. */
export function sourceHash(hash: string, salt: string | null): string | null {
  const kind = hashKind(hash);
  if (kind === 'sha256' && SHA256_HEX.test(hash) && salt) return `sha256:${Buffer.from(salt, 'utf8').toString('base64url')}:${hash.toLowerCase()}`;
  return kind && !SALTED.test(hash) ? hash : null;
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest();

/** Checks a sync user's password against their hash, whatever its kind. Never throws. */
export async function verifyUserPassword(hash: string, password: string): Promise<boolean> {
  switch (hashKind(hash)) {
    case 'argon2':
      return verifyPassword(hash, password);
    case 'bcrypt':
      try {
        return await bcrypt.compare(password, hash);
      } catch {
        return false;
      }
    case 'sha256': {
      const salted = SALTED.exec(hash);
      const salt = salted ? Buffer.from(salted[1]!, 'base64url').toString('utf8') : '';
      const expected = Buffer.from(salted ? salted[2]! : hash, 'hex');
      return timingSafeEqual(sha256(salt + password), expected);
    }
    default:
      return false;
  }
}
