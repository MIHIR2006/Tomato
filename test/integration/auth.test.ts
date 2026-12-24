import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.ts';
import { db } from '../../src/db/client.ts';
import { riders, users } from '../../src/db/schema.ts';
import { bearer } from '../helpers.ts';

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
});

const password = 'correct-horse-battery';
const register = (payload: object) => app.inject({ method: 'POST', url: '/api/auth/register', payload });
const login = (payload: object) => app.inject({ method: 'POST', url: '/api/auth/login', payload });

describe('auth', () => {
  it.each(['customer', 'restaurant', 'rider'])('registers and signs in a %s', async (role) => {
    const email = `${role}@example.test`;
    const created = await register({ role, name: role, email, password, lat: 12.97, lng: 77.59 });
    expect(created.statusCode).toBe(201);
    const user = { id: expect.any(String), role, name: role, email };
    expect(created.json()).toEqual({ token: expect.any(String), user });

    const signedIn = await login({ email: email.toUpperCase(), password });
    expect(signedIn.statusCode).toBe(200);
    expect(signedIn.json()).toEqual({ token: expect.any(String), user });

    const me = await app.inject({ url: '/api/auth/me', headers: bearer(signedIn.json().token) });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual(user);
  });

  it('gives a rider a riders row with the asked or default capacity', async () => {
    for (const [capacity, expected] of [[5, 5], [undefined, 2]]) {
      const res = await register({ role: 'rider', name: 'r', email: `cap${expected}@example.test`, password, capacity });
      const [row] = await db.select().from(riders).where(eq(riders.id, res.json().user.id));
      expect(row!.capacity).toBe(expected);
    }
  });

  it('requires a location for a restaurant', async () => {
    const res = await register({ role: 'restaurant', name: 'x', email: 'noloc@example.test', password });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('answers wrong password and unknown email the same way', async () => {
    await register({ role: 'customer', name: 'w', email: 'wrong@example.test', password });
    for (const email of ['wrong@example.test', 'nobody@example.test']) {
      const res = await login({ email, password: 'not-the-password' });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('INVALID_CREDENTIALS');
    }
  });

  it('refuses a duplicate email', async () => {
    const body = { role: 'customer', name: 'd', email: 'dup@example.test', password };
    expect((await register(body)).statusCode).toBe(201);
    const again = await register({ ...body, email: 'DUP@example.test' });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('EMAIL_TAKEN');
  });

  it('refuses admin registration', async () => {
    const res = await register({ role: 'admin', name: 'a', email: 'admin@example.test', password });
    expect(res.statusCode).toBe(400);
    expect(await db.select().from(users).where(eq(users.email, 'admin@example.test'))).toHaveLength(0);
  });

  it('uses the standard error format for a malformed body', async () => {
    const bad = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: '{"email":',
    });
    const invalid = await register({ role: 'customer' });
    for (const res of [bad, invalid]) {
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatchObject({
        code: expect.any(String),
        message: expect.any(String),
        request_id: expect.any(String),
      });
    }
  });

  it('refuses a missing or garbage token', async () => {
    for (const headers of [{}, bearer('garbage')]) {
      const res = await app.inject({ url: '/api/auth/me', headers });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('UNAUTHORIZED');
    }
  });
});
