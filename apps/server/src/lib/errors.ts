import type { FastifyError, FastifyInstance } from 'fastify';
import type { z } from 'zod';

/** An error with a stable `code` for clients; `message` is English and meant for logs and fallbacks. */
export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (message: string, code = 'bad_request', details?: unknown) => new HttpError(400, code, message, details);
export const unauthorized = (message = 'Not logged in', code = 'unauthorized') => new HttpError(401, code, message);
export const forbidden = (message = 'Not allowed', code = 'forbidden') => new HttpError(403, code, message);
export const notFound = (message = 'Not found', code = 'not_found') => new HttpError(404, code, message);
export const conflict = (message: string, code = 'conflict', details?: unknown) => new HttpError(409, code, message, details);

/** Validates untrusted input; throws a 400 listing zod's issues on failure. */
export function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw badRequest(
      result.error.issues[0]?.message ?? 'Invalid input',
      'bad_request',
      result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
  return result.data;
}

/** Both apps (admin and sync) answer errors in one shape: { error, message, details? }. */
export function installErrorHandler(app: FastifyInstance) {
  app.setErrorHandler((err: FastifyError | HttpError, req, reply) => {
    if (err instanceof HttpError) {
      return reply.code(err.statusCode).send({ error: err.code, message: err.message, details: err.details });
    }
    const status = err.statusCode ?? 500;
    if (status >= 500) {
      req.log.error(err);
      return reply.code(500).send({ error: 'internal', message: 'Internal server error' });
    }
    const code = status === 429 ? 'rate_limited' : status === 413 ? 'too_large' : (err.code ?? 'error');
    return reply.code(status).send({ error: code, message: err.message });
  });
}
