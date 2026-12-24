import type { FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors, isResponseSerializationError } from 'fastify-type-provider-zod';
import { z } from 'zod';

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (code: string, message: string, details?: unknown) => new AppError(400, code, message, details);
export const unauthorized = (message = 'Missing or invalid token') => new AppError(401, 'UNAUTHORIZED', message);
export const forbidden = (message = 'You may not do this') => new AppError(403, 'FORBIDDEN', message);
export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (code: string, message: string, details?: unknown) => new AppError(409, code, message, details);

/** Documented shape of every non-2xx response. */
export const ErrorJson = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
    request_id: z.string(),
  }),
});

/** Spread into a route's `response` schema: `response: { 200: X, ...errorResponses(401, 409) }`. */
export function errorResponses<const C extends number>(...codes: C[]): Record<C, typeof ErrorJson> {
  return Object.fromEntries(codes.map((c) => [c, ErrorJson])) as Record<C, typeof ErrorJson>;
}

const CODE_BY_STATUS: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'RATE_LIMITED',
};

/** Postgres states and socket errors that say "not now" rather than "not like this". */
const UNAVAILABLE_CODE = /^(08...|53300|57P0[123]|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE)$/;
/** The same from pg and ioredis, which give some of them no code. */
const UNAVAILABLE_MESSAGE = /^(Connection terminated|Connection is closed|Client has encountered a connection error|timeout exceeded when trying to connect|Command timed out|Reached the max retries per request)/;

/** Postgres or Redis cannot be reached at the moment. Drizzle wraps the original error as the cause. */
function isUnavailable(err: unknown): boolean {
  for (let e = err, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
    const { code } = e as { code?: unknown };
    if ((typeof code === 'string' && UNAVAILABLE_CODE.test(code)) || UNAVAILABLE_MESSAGE.test(e.message)) return true;
  }
  return false;
}

export function registerErrorHandling(app: FastifyInstance): void {
  app.setNotFoundHandler((req, reply) => {
    void reply.status(404).send({
      error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.url.split('?')[0]}`, request_id: req.id },
    });
  });

  app.setErrorHandler((err: unknown, req, reply) => {
    const send = (status: number, code: string, message: string, details?: unknown) =>
      reply.status(status).send({ error: { code, message, ...(details === undefined ? {} : { details }), request_id: req.id } });

    if (hasZodFastifySchemaValidationErrors(err)) {
      const details = err.validation.map((v) => ({
        path: v.instancePath.replace(/^\//, '').replaceAll('/', '.'),
        message: v.message,
      }));
      return send(400, 'VALIDATION_ERROR', 'Request is not valid', details);
    }
    if (err instanceof AppError) return send(err.statusCode, err.code, err.message, err.details);
    if (isResponseSerializationError(err)) {
      req.log.error({ err, issues: err.cause.issues }, 'response did not match its schema');
      return send(500, 'INTERNAL_ERROR', 'Something went wrong');
    }

    const status = (err as { statusCode?: number }).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return send(status, CODE_BY_STATUS[status] ?? 'BAD_REQUEST', (err as Error).message);
    }
    if (isUnavailable(err)) {
      req.log.error({ err }, 'Postgres or Redis unavailable');
      reply.header('retry-after', '1');
      return send(503, 'SERVICE_UNAVAILABLE', 'The service is recovering, try again in a moment');
    }
    req.log.error({ err }, 'unhandled error');
    return send(500, 'INTERNAL_ERROR', 'Something went wrong');
  });
}
