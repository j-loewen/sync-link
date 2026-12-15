import { createHash, randomBytes } from 'node:crypto';

/** A new random secret (256 bits, base64url). */
export const newToken = () => randomBytes(32).toString('base64url');

/** What is stored instead of a token: its SHA-256. A stolen database holds no usable tokens. */
export const hashToken = (token: string) => createHash('sha256').update(token).digest('base64url');
