import type { FastifyBaseLogger } from 'fastify';
import pino from 'pino';
import type { AppConfig } from './config';

/** Fastify's view of a pino logger, so apps built with it keep Fastify's default types. */
export type Logger = FastifyBaseLogger;

/** One logger for the process; the apps and services log through children with a prefix. */
export function createLogger(config: Pick<AppConfig, 'logLevel'>): Logger {
  return pino({ level: config.logLevel });
}

export const childLogger = (root: Logger, prefix: string): Logger => root.child({}, { msgPrefix: `[${prefix}] ` });
