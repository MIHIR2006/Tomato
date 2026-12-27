import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.ts';
import { db, pool } from '../../src/db/client.ts';
import { offers, orderEvents, orders, riders, type OfferRow } from '../../src/db/schema.ts';
import { offsetPoint, type Point } from '../../src/lib/geo.ts';
import { claimWaitingOrders, dispatchOrder, expireOffer, getSurge } from '../../src/modules/dispatch/engine.ts';
import { closeDispatchQueue } from '../../src/modules/dispatch/queue.ts';
import { startDispatchWorker } from '../../src/modules/dispatch/worker.ts';
import { recordLocation } from '../../src/modules/riders/location.ts';
import { redis } from '../../src/redis.ts';
import { bearer, CENTRE, seedOrder, seedRider, seedUser, waitFor } from '../helpers.ts';

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await closeDispatchQueue();
});
beforeEach(async () => {
  await pool.query('TRUNCATE users, riders, orders, offers, order_events, payment_events RESTART IDENTITY CASCADE');
  await redis.flushdb();
});

const riderAt = async (at: Point, capacity = 2) => {
  const { id } = await seedRider(capacity);
  await recordLocation(id, at);
  return id;
};
const riderKmAway = (km: number, capacity?: number) => riderAt(offsetPoint(CENTRE, km, 90), capacity);
const token = (id: string) => bearer(app.signToken({ id, role: 'rider' }));

const pendingOffer = async (orderId: string): Promise<OfferRow | undefined> =>
  (await db.select().from(offers).where(and(eq(offers.orderId, orderId), eq(offers.status, 'PENDING'))))[0];
const orderRow = async (id: string) => (await db.select().from(orders).where(eq(orders.id, id)))[0]!;
const riderRow = async (id: string) => (await db.select().from(riders).where(eq(riders.id, id)))[0]!;
const eventTypes = async (orderId: string) =>
  (await db.select().from(orderEvents).where(eq(orderEvents.orderId, orderId)).orderBy(orderEvents.id)).map((e) => e.type);
const letOfferLapse = (id: string) =>
  db.update(offers).set({ expiresAt: sql`clock_timestamp() - interval '1 millisecond'` }).where(eq(offers.id, id));

const respond = (riderId: string, offerId: string, answer: 'accept' | 'reject', as = riderId) =>
  app.inject({ method: 'POST', url: `/api/riders/${riderId}/offers/${offerId}/${answer}`, headers: token(as) });
const listOffers = (riderId: string, as = riderId) =>
  app.inject({ method: 'GET', url: `/api/riders/${riderId}/offers`, headers: token(as) });

describe('choosing a rider', () => {
  it('offers the order to the nearest rider and reserves a slot', async () => {
    await riderKmAway(3);
    const near = await riderKmAway(0.5);
    await riderKmAway(1.5);
    const order = await seedOrder({ status: 'READY' });

    expect(await dispatchOrder(order.id)).toBe('offered');

    const offer = (await pendingOffer(order.id))!;
    expect(offer.riderId).toBe(near);
    expect(offer.distanceKm).toBeCloseTo(0.5, 1);
    expect(await riderRow(near)).toMatchObject({ pendingOffers: 1, activeOrders: 0 });
    expect((await orderRow(order.id)).nextDispatchAt).toBeNull();
    expect(await eventTypes(order.id)).toEqual(['OFFER_SENT']);
    const { rows } = await pool.query('SELECT extract(epoch FROM expires_at - now()) AS ttl FROM offers');
    expect(Number(rows[0].ttl)).toBeGreaterThan(25);
    expect(Number(rows[0].ttl)).toBeLessThanOrEqual(30);
  });

  it('skips full riders and riders who went silent', async () => {
    const full = await riderKmAway(0.2, 1);
    await seedOrder({ status: 'PICKED_UP', riderId: full });
    const silent = await riderKmAway(0.3);
    await redis.zadd('riders:seen', Date.now() - 61_000, silent);
    const free = await riderKmAway(2);
    const order = await seedOrder({ status: 'READY' });

    await dispatchOrder(order.id);

    expect((await pendingOffer(order.id))!.riderId).toBe(free);
  });

  it('does not offer to a rider outside the radius, and schedules a retry', async () => {
    await riderKmAway(8);
    const order = await seedOrder({ status: 'READY' });

    expect(await dispatchOrder(order.id)).toBe('no_rider');

    expect(await pendingOffer(order.id)).toBeUndefined();
    const after = await orderRow(order.id);
    expect(after).toMatchObject({ dispatchAttempts: 1, dispatchRound: 0 });
    expect(after.nextDispatchAt!.getTime()).toBeGreaterThan(Date.now());

    await dispatchOrder(order.id);
    expect(await eventTypes(order.id)).toEqual(['NO_RIDER_FOUND']);
  });

  it('widens the radius with failed attempts, but never past the maximum', async () => {
    const eightKm = await riderKmAway(8);
    const waited = await seedOrder({ status: 'READY', overrides: { dispatchAttempts: 4 } });
    await dispatchOrder(waited.id);
    expect((await pendingOffer(waited.id))!.riderId).toBe(eightKm);

    await redis.flushdb();
    await riderKmAway(14);
    const remote = await seedOrder({ status: 'READY', overrides: { dispatchAttempts: 50 } });
    expect(await dispatchOrder(remote.id)).toBe('no_rider');
  });

  it('ignores orders that are not waiting for a rider', async () => {
    const rider = await riderKmAway(1);
    const accepted = await seedOrder({ status: 'ACCEPTED' });
    const assigned = await seedOrder({ status: 'READY', riderId: rider });
    expect(await dispatchOrder(accepted.id)).toBe('skipped');
    expect(await dispatchOrder(assigned.id)).toBe('skipped');
    expect(await db.$count(offers)).toBe(0);
  });
});

/** READY orders in one place, inserted together. */
async function seedMany(count: number, pickup: Point, readyMinutesAgo: number, dispatchAttempts = 0): Promise<number> {
  const customerId = (await seedUser('customer')).id;
  const restaurantId = (await seedUser('restaurant', pickup)).id;
  const readyAt = new Date(Date.now() - readyMinutesAgo * 60_000);
  await Promise.all(
    Array.from({ length: count }, () =>
      seedOrder({ status: 'READY', customerId, restaurantId, pickup, overrides: { readyAt, nextDispatchAt: readyAt, dispatchAttempts } }),
    ),
  );
  return count;
}

describe('waiting orders', () => {
  it('back off with failed attempts, up to 30 s, but a wake-up leaves the schedule alone', async () => {
    const waitAfter = async (dispatchAttempts: number) => {
      const order = await seedOrder({ status: 'READY', overrides: { dispatchAttempts } });
      expect(await dispatchOrder(order.id)).toBe('no_rider');
      const { rows } = await pool.query('SELECT extract(epoch FROM next_dispatch_at - now()) AS s FROM orders WHERE id = $1', [order.id]);
      return Number(rows[0].s);
    };
    expect(await waitAfter(0)).toBeCloseTo(2, 0);
    expect(await waitAfter(5)).toBeCloseTo(4, 0);
    expect(await waitAfter(12)).toBeCloseTo(8, 0);
    expect(await waitAfter(40)).toBeCloseTo(30, 0);

    const order = await seedOrder({ status: 'READY' });
    expect(await dispatchOrder(order.id, { woken: true })).toBe('no_rider');
    expect(await orderRow(order.id)).toMatchObject({ dispatchAttempts: 0, nextDispatchAt: order.nextDispatchAt });
  });

  it('raise surge only where they are, and only while recent', async () => {
    const city = offsetPoint(CENTRE, 300, 200);
    const farCity = offsetPoint(CENTRE, 600, 200);
    await riderAt(city);
    await seedMany(1, city, 0);
    await seedMany(20, farCity, 5);
    await seedMany(30, farCity, 31);

    expect(await getSurge(city)).toMatchObject({ waiting_orders: 1, free_slots: 2, surge: 0.5, online_riders: 1 });
    expect(await getSurge(farCity)).toMatchObject({ waiting_orders: 20, free_slots: 0, surge: 20 });
    const everywhere = await waitFor(async () => {
      const surge = await getSurge();
      return surge.waiting_orders > 0 && surge;
    });
    expect(everywhere).toMatchObject({ waiting_orders: 21, free_slots: 2 });
  });
});

describe('answers', () => {
  it('lists the offer for its rider only, and accepting assigns the order', async () => {
    const rider = await riderKmAway(1);
    const other = await riderKmAway(4);
    const order = await seedOrder({ status: 'READY', overrides: { dropAddress: '12 MG Road' } });
    await dispatchOrder(order.id);
    const offer = (await pendingOffer(order.id))!;

    const listed = await listOffers(rider);
    expect(listed.statusCode).toBe(200);
    expect(listed.json().offers).toEqual([expect.objectContaining({ offer_id: offer.id, order_id: order.id })]);
    // The customer's address is for the rider who takes the order, not for everyone who is asked.
    expect(listed.json().offers[0].dropoff).toEqual({ lat: order.dropLat, lng: order.dropLng, address: null });
    expect((await listOffers(other)).json()).toEqual({ offers: [] });

    const accepted = await respond(rider, offer.id, 'accept');
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({
      offer_id: offer.id,
      order_id: order.id,
      status: 'ACCEPTED',
      order: { id: order.id, status: 'READY', rider_id: rider, dropoff: { address: '12 MG Road' } },
    });
    expect(await orderRow(order.id)).toMatchObject({ riderId: rider, nextDispatchAt: null, batchId: null });
    expect(await riderRow(rider)).toMatchObject({ pendingOffers: 0, activeOrders: 1 });
    expect(await eventTypes(order.id)).toEqual(['OFFER_SENT', 'OFFER_ACCEPTED']);
    expect((await listOffers(rider)).json()).toEqual({ offers: [] });

    const again = await respond(rider, offer.id, 'accept');
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('OFFER_ALREADY_ACCEPTED');

    const mine = await app.inject({ method: 'GET', url: `/api/riders/${rider}/orders`, headers: token(rider) });
    expect(mine.json().orders.map((o: { id: string }) => o.id)).toEqual([order.id]);
  });

  it('moves to the next rider after a reject', async () => {
    const first = await riderKmAway(1);
    const second = await riderKmAway(2);
    const order = await seedOrder({ status: 'READY' });
    await dispatchOrder(order.id);
    const offer = (await pendingOffer(order.id))!;
    expect(offer.riderId).toBe(first);

    const res = await respond(first, offer.id, 'reject');
    expect(res.json()).toEqual({ offer_id: offer.id, order_id: order.id, status: 'REJECTED' });
    expect(await riderRow(first)).toMatchObject({ pendingOffers: 0 });
    expect((await orderRow(order.id)).nextDispatchAt!.getTime()).toBeLessThanOrEqual(Date.now() + 100);

    await dispatchOrder(order.id);
    expect((await pendingOffer(order.id))!.riderId).toBe(second);

    const late = await respond(first, offer.id, 'accept');
    expect(late.statusCode).toBe(409);
    expect(late.json().error.code).toBe('OFFER_NOT_AVAILABLE');
  });

  it('moves to the next rider after expiry, and starts a new round when everyone was asked', async () => {
    const first = await riderKmAway(1);
    const second = await riderKmAway(2);
    const order = await seedOrder({ status: 'READY' });

    for (const expected of [first, second]) {
      await dispatchOrder(order.id);
      const offer = (await pendingOffer(order.id))!;
      expect(offer.riderId).toBe(expected);
      expect(await expireOffer(offer.id)).toBe(false); // not due yet
      await letOfferLapse(offer.id);
      expect(await expireOffer(offer.id)).toBe(true);
      expect(await expireOffer(offer.id)).toBe(false);
    }
    expect(await dispatchOrder(order.id)).toBe('no_rider');
    expect((await orderRow(order.id)).dispatchRound).toBe(1);
    await dispatchOrder(order.id);
    expect(await pendingOffer(order.id)).toMatchObject({ riderId: first, round: 1 });
    expect(await riderRow(first)).toMatchObject({ pendingOffers: 1 });
    expect(await riderRow(second)).toMatchObject({ pendingOffers: 0 });
  });

  it('refuses a late accept even when the timeout job has not run', async () => {
    const rider = await riderKmAway(1);
    const order = await seedOrder({ status: 'READY' });
    await dispatchOrder(order.id);
    const offer = (await pendingOffer(order.id))!;
    await letOfferLapse(offer.id);

    expect((await listOffers(rider)).json()).toEqual({ offers: [] });
    const res = await respond(rider, offer.id, 'accept');
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('OFFER_EXPIRED');
    expect((await orderRow(order.id)).riderId).toBeNull();

    await expireOffer(offer.id);
    expect((await respond(rider, offer.id, 'accept')).json().error.code).toBe('OFFER_EXPIRED');
  });

  it('refuses other riders, other roles and bad ids', async () => {
    const rider = await riderKmAway(1);
    const other = await riderKmAway(4);
    const order = await seedOrder({ status: 'READY' });
    await dispatchOrder(order.id);
    const offer = (await pendingOffer(order.id))!;

    expect((await respond(rider, offer.id, 'accept', other)).statusCode).toBe(403);
    expect((await listOffers(rider, other)).statusCode).toBe(403);
    expect((await respond(other, offer.id, 'accept')).statusCode).toBe(404);
    expect((await respond(other, offer.id, 'reject')).statusCode).toBe(404);
    expect((await respond(rider, 'nope', 'accept')).statusCode).toBe(400);
    const url = `/api/riders/${rider}/offers`;
    expect((await app.inject({ url })).statusCode).toBe(401);
    const customer = bearer(app.signToken({ id: order.customerId, role: 'customer' }));
    expect((await app.inject({ url, headers: customer })).statusCode).toBe(403);
    expect((await pendingOffer(order.id))!.id).toBe(offer.id);
  });
});

describe('silent riders', () => {
  it('prefers a rider who is still pinging over a nearer one who missed pings', async () => {
    const quiet = await riderKmAway(0.5);
    await redis.zadd('riders:seen', Date.now() - 13_000, quiet);
    const pinging = await riderKmAway(3, 1);

    const order = await seedOrder({ status: 'READY' });
    await dispatchOrder(order.id);
    expect(await pendingOffer(order.id)).toMatchObject({ riderId: pinging, reason: { rank: 2, stale: false } });

    const next = await seedOrder({ status: 'READY' });
    await dispatchOrder(next.id);
    expect(await pendingOffer(next.id)).toMatchObject({ riderId: quiet, reason: { rank: 1, stale: true } });
  });

  it('ranks a rider who ignored an offer last, until they answer one', async () => {
    const near = await riderKmAway(1);
    const far = await riderKmAway(3, 1);
    const cooldown = `dispatch:cooldown:${near}`;
    const offerNow = async () => {
      const order = await seedOrder({ status: 'READY', drop: offsetPoint(CENTRE, 5, Math.random() * 360) });
      await dispatchOrder(order.id);
      return (await pendingOffer(order.id))!;
    };

    const ignored = await offerNow();
    expect(ignored.riderId).toBe(near);
    expect(ignored.reason).toMatchObject({ candidates: 2, radius_km: 5, rank: 1, batched_with: null, stale: false, cooled_down: false });
    expect(typeof ignored.reason.surge).toBe('number');
    await letOfferLapse(ignored.id);
    await expireOffer(ignored.id);
    expect(await redis.ttl(cooldown)).toBeGreaterThan(55);
    expect(await redis.ttl(cooldown)).toBeLessThanOrEqual(60);

    const passedOn = await offerNow();
    expect(passedOn.riderId).toBe(far);
    expect(passedOn.reason).toMatchObject({ rank: 2, cooled_down: false });

    // The other rider is full now, so the one in cooldown is still asked.
    const lastResort = await offerNow();
    expect(lastResort.riderId).toBe(near);
    expect(lastResort.reason).toMatchObject({ rank: 1, cooled_down: true });

    await respond(near, lastResort.id, 'accept');
    expect(await redis.exists(cooldown)).toBe(0);

    await redis.set(cooldown, '1', 'EX', 60);
    await respond(near, (await offerNow()).id, 'reject');
    expect(await redis.exists(cooldown)).toBe(0);
  });
});

describe('batching', () => {
  it('sends a second order on the same route to the same rider, with one batch id', async () => {
    const drop = offsetPoint(CENTRE, 3, 0);
    const busy = await riderKmAway(1.3);
    const first = await seedOrder({ status: 'READY', drop });
    await dispatchOrder(first.id);
    await respond(busy, (await pendingOffer(first.id))!.id, 'accept');

    const nearer = await riderKmAway(1);
    const second = await seedOrder({ status: 'READY', drop: offsetPoint(drop, 0.5, 90) });
    await dispatchOrder(second.id);
    const offer = (await pendingOffer(second.id))!;
    expect(offer.riderId).toBe(busy);
    expect((await listOffers(busy)).json().offers[0].batched_with).toBe(first.id);
    await respond(busy, offer.id, 'accept');

    const [a, b] = [await orderRow(first.id), await orderRow(second.id)];
    expect(a.batchId).not.toBeNull();
    expect(b.batchId).toBe(a.batchId);

    const elsewhere = await seedOrder({ status: 'READY', drop: offsetPoint(CENTRE, 4, 180) });
    await dispatchOrder(elsewhere.id);
    expect((await pendingOffer(elsewhere.id))!.riderId).toBe(nearer);
  });

  it('links two pending offers whichever is accepted first', async () => {
    const rider = await riderKmAway(1);
    const [first, second] = [await seedOrder({ status: 'READY' }), await seedOrder({ status: 'READY' })];
    await dispatchOrder(first.id);
    await dispatchOrder(second.id);
    expect((await pendingOffer(second.id))!.reason.batched_with).toBe(first.id);

    await respond(rider, (await pendingOffer(second.id))!.id, 'accept');
    expect((await orderRow(second.id)).batchId).toBeNull(); // nothing to share it with yet
    await respond(rider, (await pendingOffer(first.id))!.id, 'accept');
    const batches = await db.select({ id: orders.batchId }).from(orders).where(inArray(orders.id, [first.id, second.id]));
    expect(batches[0]!.id).not.toBeNull();
    expect(batches[0]!.id).toBe(batches[1]!.id);
  });
});

describe('worker', () => {
  it('claims each waiting order once', async () => {
    const order = await seedOrder({ status: 'READY' });
    await seedOrder({ status: 'READY', overrides: { nextDispatchAt: new Date(Date.now() + 60_000) } });
    const claims = await Promise.all([claimWaitingOrders(), claimWaitingOrders(), claimWaitingOrders()]);
    expect(claims.flat()).toEqual([order.id]);
  });

  it('recovers an order whose job was never enqueued, and retries when a rider frees up', async () => {
    const rider = await riderKmAway(1, 1);
    const worker = await startDispatchWorker();
    try {
      const lost = await seedOrder({ status: 'READY' });
      const offer = await waitFor(() => pendingOffer(lost.id), 4_000);
      expect((await respond(rider, offer.id, 'accept')).statusCode).toBe(200);

      const waiting = await seedOrder({ status: 'READY' });
      await waitFor(async () => (await eventTypes(waiting.id)).includes('NO_RIDER_FOUND'), 4_000);
      expect(await pendingOffer(waiting.id)).toBeUndefined();

      const admin = bearer(app.signToken({ id: rider, role: 'admin' }));
      for (const status of ['PICKED_UP', 'DELIVERED']) {
        const res = await app.inject({ method: 'POST', url: `/api/orders/${lost.id}/status`, headers: admin, payload: { status } });
        expect(res.statusCode).toBe(200);
      }
      const freed = Date.now();
      await waitFor(() => pendingOffer(waiting.id), 4_000);
      expect(Date.now() - freed).toBeLessThan(1_000);
    } finally {
      await worker.close();
    }
  });

  it('is not starved by orders nobody can serve', async () => {
    // Shared CI machines are several times slower than a laptop; the limits stay strict elsewhere.
    const slack = process.env.CI ? 3 : 1;
    const abandoned = await seedMany(1_200, offsetPoint(CENTRE, 500, 0), 60, 25);
    const worker = await startDispatchWorker();
    try {
      await waitFor(async () => (await db.$count(orderEvents, eq(orderEvents.type, 'NO_RIDER_FOUND'))) === abandoned, 8_000 * slack);
      await riderKmAway(1);
      const order = await seedOrder({ status: 'READY' }); // its own job was lost
      const placed = Date.now();
      await waitFor(() => pendingOffer(order.id), 5_000 * slack);
      expect(Date.now() - placed).toBeLessThan(3_000 * slack);
    } finally {
      await worker.close();
    }
  }, 60_000);

  it('wakes a backed-off order when a rider comes online nearby, and survives malformed messages', async () => {
    const order = await seedOrder({
      status: 'READY',
      overrides: { dispatchAttempts: 25, nextDispatchAt: new Date(Date.now() + 30_000) },
    });
    const worker = await startDispatchWorker();
    try {
      for (const raw of ['{', 'null', '7', '{"rider_id":"x"}']) {
        await redis.publish('riders:online', raw);
        await redis.publish('order:x', raw);
      }
      const rider = await riderKmAway(2);
      expect((await waitFor(() => pendingOffer(order.id), 1_500)).riderId).toBe(rider);
    } finally {
      await worker.close();
    }
  });

  it('expires an unanswered offer and passes the order on', async () => {
    const first = await riderKmAway(1);
    const second = await riderKmAway(2);
    const order = await seedOrder({ status: 'READY' });
    await dispatchOrder(order.id);
    await letOfferLapse((await pendingOffer(order.id))!.id);
    const worker = await startDispatchWorker();
    try {
      await waitFor(async () => (await pendingOffer(order.id))?.riderId === second, 4_000);
      expect(await riderRow(first)).toMatchObject({ pendingOffers: 0 });
    } finally {
      await worker.close();
    }
  });
});
