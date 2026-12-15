import type { FastifyRequest } from 'fastify';
import type { Db } from '../db';
import { unauthorized } from '../lib/errors';
import { authenticateDevice, type AuthenticatedDevice } from '../services/devices';

/**
 * The device a request on the sync port comes from (`Authorization: Bearer <token>`); throws
 * 401/403 when it may not sync. Every device route except /sync/v1/login calls it.
 */
export function requireDevice(db: Db, req: FastifyRequest): AuthenticatedDevice {
  const header = req.headers.authorization ?? '';
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) throw unauthorized('Missing device token (Authorization: Bearer <token>)', 'invalid_token');
  const auth = authenticateDevice(db, match[1]!, req.ip);
  if (req.syncLog) req.syncLog.device = auth;
  return auth;
}
