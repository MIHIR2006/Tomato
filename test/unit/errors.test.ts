import Fastify from 'fastify';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { describe, expect, it } from 'vitest';
import { conflict, registerErrorHandling } from '../../src/lib/errors.ts';

async function answerTo(err: Error) {
  const app = Fastify();
  registerErrorHandling(app);
  app.get('/', async () => {
    throw err;
  });
  const res = await app.inject('/');
  await app.close();
  return { status: res.statusCode, code: res.json().error.code, retryAfter: res.headers['retry-after'], body: res.body };
}

const withCode = (message: string, code: string) => Object.assign(new Error(message), { code });
const failedQuery = (cause: Error) => new DrizzleQueryError('select secret_column from orders', ['p1'], cause);

describe('error handler', () => {
  it.each([
    ['Postgres shutting down', failedQuery(withCode('terminating connection due to administrator command', '57P01'))],
    ['too many Postgres connections', failedQuery(withCode('sorry, too many clients already', '53300'))],
    ['Postgres refusing connections', failedQuery(withCode('connect ECONNREFUSED', 'ECONNREFUSED'))],
    ['a connection cut in a transaction', new Error('Connection terminated unexpectedly')],
    ['a client that is no longer usable', failedQuery(new Error('Client has encountered a connection error and is not queryable'))],
    ['a closed Redis connection', new Error('Connection is closed.')],
    ['a Redis command without an answer', new Error('Command timed out')],
  ])('asks the client to try again after %s', async (_name, err) => {
    const answer = await answerTo(err);
    expect(answer).toMatchObject({ status: 503, code: 'SERVICE_UNAVAILABLE', retryAfter: '1' });
    expect(answer.body).not.toContain('secret_column');
  });

  it.each([
    ['a bug', new TypeError('x is not a function')],
    ['a constraint violation', failedQuery(withCode('duplicate key value', '23505'))],
  ])('does not promise that a retry helps after %s', async (_name, err) => {
    const answer = await answerTo(err);
    expect(answer).toMatchObject({ status: 500, code: 'INTERNAL_ERROR', retryAfter: undefined });
    expect(answer.body).not.toContain('secret_column');
  });

  it('keeps deliberate errors as they are', async () => {
    expect(await answerTo(conflict('OFFER_EXPIRED', 'This offer expired'))).toMatchObject({ status: 409, code: 'OFFER_EXPIRED' });
  });
});
