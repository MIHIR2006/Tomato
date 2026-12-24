import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.ts';
import { config } from '../../src/config.ts';
import { offsetPoint, type Point } from '../../src/lib/geo.ts';
import {
  countOnlineRiders,
  findNearbyRiders,
  getRiderLocation,
  recordLocation,
  startPresenceSweeper,
  sweepOfflineRiders,
} from '../../src/modules/riders/location.ts';
import { closeHub } from '../../src/modules/tracking/hub.ts';
import { redis } from '../../src/redis.ts';
import { bearer, CENTRE, seedRider, seedUser, waitFor } from '../helpers.ts';

let app: App;
let rider: Awaited<ReturnType<typeof seedRider>>;
let riderAuth: { authorization: string };

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await closeHub();
});
beforeEach(async () => {
  await redis.del('riders:geo', 'riders:seen', 'riders:last');
  rider = await seedRider();
  riderAuth = bearer(app.signToken(rider));
});

const ping = (id: string, payload: unknown, headers: Record<string, string> = riderAuth) =>
  app.inject({ method: 'POST', url: `/api/riders/${id}/location`, headers, payload: payload as object });

/** As if the last ping had been `ms` ago. */
const silentFor = (id: string, ms: number) => redis.zadd('riders:seen', Date.now() - ms, id);
const isIndexed = async (id: string) => (await redis.zscore('riders:geo', id)) !== null;
const nearbyIds = async (radiusKm = 5, limit = 10) => (await findNearbyRiders(CENTRE, radiusKm, limit)).map((r) => r.rider_id);

describe('POST /riders/:id/location', () => {
  it('stores the position and brings the rider online', async () => {
    const res = await ping(rider.id, { lat: 12.9753124, lng: 77.6012345 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ rider_id: rider.id, lat: 12.9753124, lng: 77.6012345, seen_at: expect.any(String), online: true });
    expect(await getRiderLocation(rider.id)).toEqual(res.json());
    expect(await countOnlineRiders()).toBe(1);
  });

  it.each([
    { latitude: 12.98, longitude: 77.6 },
    { lat: 12.98, lon: 77.6 },
  ])('accepts the alias form %o', async (body) => {
    const res = await ping(rider.id, body);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ lat: 12.98, lng: 77.6 });
  });

  it.each([{ lat: 91, lng: 77 }, { lat: 12, lng: 181 }, { lat: '12.9', lng: 77 }, { lat: 12.9 }, {}])(
    'rejects %o',
    async (body) => {
      const res = await ping(rider.id, body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
      expect(await getRiderLocation(rider.id)).toBeNull();
    },
  );

  it('is for that rider only', async () => {
    const other = await seedRider();
    const customer = await seedUser('customer');
    expect((await ping(other.id, CENTRE)).statusCode).toBe(403);
    expect((await ping(rider.id, CENTRE, bearer(app.signToken(customer)))).statusCode).toBe(403);
    expect((await ping(rider.id, CENTRE, {})).statusCode).toBe(401);
    expect(await getRiderLocation(other.id)).toBeNull();
  });

  it('keeps one entry per rider however many pings arrive', async () => {
    for (let i = 0; i < 20; i++) await recordLocation(rider.id, offsetPoint(CENTRE, i / 10, 0));
    expect(await redis.zcard('riders:geo')).toBe(1);
    expect(await redis.zcard('riders:seen')).toBe(1);
    expect(await redis.hlen('riders:last')).toBe(1);
  });
});

describe('GET /riders/:id/location', () => {
  const read = (id: string, headers: Record<string, string>) =>
    app.inject({ method: 'GET', url: `/api/riders/${id}/location`, headers });

  it('is 404 until the first ping, then keeps the last position after the rider goes offline', async () => {
    expect((await read(rider.id, riderAuth)).statusCode).toBe(404);
    await ping(rider.id, CENTRE);
    await silentFor(rider.id, config.RIDER_OFFLINE_AFTER_MS + 1000);
    await sweepOfflineRiders();
    const res = await read(rider.id, riderAuth);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ...CENTRE, online: false });
  });

  it('is for the rider and admins', async () => {
    await ping(rider.id, CENTRE);
    const [other, customer, admin] = [await seedRider(), await seedUser('customer'), await seedUser('admin')];
    expect((await read(rider.id, bearer(app.signToken(other)))).statusCode).toBe(403);
    expect((await read(rider.id, bearer(app.signToken(customer)))).statusCode).toBe(403);
    expect((await read(rider.id, bearer(app.signToken(admin)))).statusCode).toBe(200);
  });
});

describe('nearest riders', () => {
  const at = async (km: number, bearing = 0): Promise<string> => {
    const { id } = await seedRider();
    await recordLocation(id, offsetPoint(CENTRE, km, bearing));
    return id;
  };

  it('come nearest first, inside the radius, up to the limit', async () => {
    const far = await at(4, 200);
    const near = await at(0.5, 10);
    const middle = await at(2, 100);
    const outside = await at(6, 300);

    const found = await findNearbyRiders(CENTRE, 5, 10);
    expect(found.map((r) => r.rider_id)).toEqual([near, middle, far]);
    [0.5, 2, 4].forEach((km, i) => expect(found[i]!.distance_km).toBeCloseTo(km, 1));
    const expected: Point = offsetPoint(CENTRE, 0.5, 10);
    expect(found[0]!.lat).toBeCloseTo(expected.lat, 4);
    expect(found[0]!.lng).toBeCloseTo(expected.lng, 4);

    expect(await nearbyIds(5, 2)).toEqual([near, middle]);
    expect(await nearbyIds(8)).toEqual([near, middle, far, outside]);
    expect(await nearbyIds(5, 0)).toEqual([]);
  });

  it('are served over HTTP to admins only', async () => {
    const id = await at(1);
    const admin = await seedUser('admin');
    const restaurant = await seedUser('restaurant');
    const url = `/api/riders/nearby?lat=${CENTRE.lat}&lng=${CENTRE.lng}&radius_km=3&limit=5`;
    const res = await app.inject({ method: 'GET', url, headers: bearer(app.signToken(admin)) });
    expect(res.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url, headers: bearer(app.signToken(restaurant)) })).statusCode).toBe(403);
    expect(res.json().riders).toEqual([{ rider_id: id, lat: expect.any(Number), lng: expect.any(Number), distance_km: expect.any(Number) }]);
    expect((await app.inject({ method: 'GET', url, headers: riderAuth })).statusCode).toBe(403);
    const invalid = await app.inject({ method: 'GET', url: '/api/riders/nearby?lat=12', headers: bearer(app.signToken(admin)) });
    expect(invalid.statusCode).toBe(400);
  });
});

describe('offline detection', () => {
  it('is exact at read time, before any sweep', async () => {
    await recordLocation(rider.id, CENTRE);
    await silentFor(rider.id, config.RIDER_OFFLINE_AFTER_MS - 5000);
    expect(await nearbyIds()).toEqual([rider.id]);
    expect(await countOnlineRiders()).toBe(1);

    await silentFor(rider.id, config.RIDER_OFFLINE_AFTER_MS);
    expect(await isIndexed(rider.id)).toBe(true);
    expect(await nearbyIds()).toEqual([]);
    expect(await countOnlineRiders()).toBe(0);
    expect((await getRiderLocation(rider.id))!.online).toBe(false);
  });

  it('finds an online rider behind a crowd of silent ones', async () => {
    const pipeline = redis.pipeline();
    for (let i = 0; i < 150; i++) {
      const p = offsetPoint(CENTRE, 0.1 + i / 1000, i);
      pipeline.geoadd('riders:geo', p.lng, p.lat, `silent-${i}`).zadd('riders:seen', Date.now() - 90_000, `silent-${i}`);
    }
    await pipeline.exec();
    await recordLocation(rider.id, offsetPoint(CENTRE, 3, 0));
    expect(await nearbyIds(5, 1)).toEqual([rider.id]);
  });

  it('the sweeper drops silent riders only, and a new ping brings them back', async () => {
    const active = await seedRider();
    await recordLocation(rider.id, CENTRE);
    await recordLocation(active.id, CENTRE);
    await silentFor(rider.id, config.RIDER_OFFLINE_AFTER_MS + 1);

    const sweeper = startPresenceSweeper(20);
    try {
      await waitFor(async () => !(await isIndexed(rider.id)), 3000, 20);
    } finally {
      await sweeper.close();
    }
    expect(await isIndexed(active.id)).toBe(true);
    expect(await redis.zscore('riders:seen', rider.id)).not.toBeNull();

    await ping(rider.id, CENTRE);
    expect((await nearbyIds()).sort()).toEqual([rider.id, active.id].sort());
    expect((await getRiderLocation(rider.id))!.online).toBe(true);
  });
});
