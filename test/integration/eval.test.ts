import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.ts';
import { db } from '../../src/db/client.ts';
import { users } from '../../src/db/schema.ts';
import { haversineKm } from '../../src/lib/geo.ts';
import { bearer } from '../helpers.ts';

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
});

const near = { lat: 19.076, lng: 72.8777 };
const create = (payload: object) => app.inject({ method: 'POST', url: '/api/eval/actors', payload });

describe('POST /api/eval/actors', () => {
  it('returns the exact shape and working tokens', async () => {
    const res = await create({ riders: 100, restaurants: 3, customers: 5, near, rider_capacity: 3 });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['customers', 'restaurants', 'riders']);
    expect(body.riders).toHaveLength(100);
    expect(body.restaurants).toHaveLength(3);
    expect(body.customers).toHaveLength(5);
    for (const r of body.riders) {
      expect(r).toEqual({ id: expect.any(String), token: expect.any(String), capacity: 3 });
    }
    for (const a of [...body.restaurants, ...body.customers]) {
      expect(a).toEqual({ id: expect.any(String), token: expect.any(String) });
    }

    for (const [role, list] of [['rider', body.riders], ['restaurant', body.restaurants], ['customer', body.customers]]) {
      const me = await app.inject({ url: '/api/auth/me', headers: bearer(list[0].token) });
      expect(me.statusCode).toBe(200);
      expect(me.json()).toMatchObject({ id: list[0].id, role });
    }

    const [restaurant] = await db.select().from(users).where(eq(users.id, body.restaurants[0].id));
    expect({ lat: restaurant!.lat, lng: restaurant!.lng }).toEqual(near);
    const [customer] = await db.select().from(users).where(eq(users.id, body.customers[0].id));
    const km = haversineKm(near, { lat: customer!.lat!, lng: customer!.lng! });
    expect(km).toBeGreaterThan(0.95);
    expect(km).toBeLessThan(3.05);
  });

  it('defaults every count to zero', async () => {
    const res = await create({});
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ riders: [], restaurants: [], customers: [] });
  });

  it('rejects counts over 1000', async () => {
    const res = await create({ riders: 1001 });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });
});
