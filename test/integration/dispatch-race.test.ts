import { and, eq, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.ts';
import { db, pool } from '../../src/db/client.ts';
import { offers, orders, type OfferRow } from '../../src/db/schema.ts';
import { offsetPoint, type Point } from '../../src/lib/geo.ts';
import { dispatchOrder, expireOffer } from '../../src/modules/dispatch/engine.ts';
import { closeDispatchQueue, enqueueDispatch } from '../../src/modules/dispatch/queue.ts';
import { startDispatchWorker } from '../../src/modules/dispatch/worker.ts';
import { transitionOrder } from '../../src/modules/orders/service.ts';
import { recordLocation } from '../../src/modules/riders/location.ts';
import { redis } from '../../src/redis.ts';
import { bearer, CENTRE, seedOrder, seedRider, seedUser, waitFor } from '../helpers.ts';

const REPETITIONS = 25;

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

const times = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
const riderAt = async (at: Point, capacity = 2) => {
  const { id } = await seedRider(capacity);
  await recordLocation(id, at);
  return id;
};
const accept = (offer: OfferRow) =>
  app.inject({
    method: 'POST',
    url: `/api/riders/${offer.riderId}/offers/${offer.id}/accept`,
    headers: bearer(app.signToken({ id: offer.riderId, role: 'rider' })),
  });
const pendingOffers = () => db.select().from(offers).where(eq(offers.status, 'PENDING'));
const pendingFor = async (orderId: string) =>
  (await db.select().from(offers).where(and(eq(offers.orderId, orderId), eq(offers.status, 'PENDING'))))[0]!;
const orderRow = async (id: string) => (await db.select().from(orders).where(eq(orders.id, id)))[0]!;
const unassigned = () => db.$count(orders, and(eq(orders.status, 'READY'), isNull(orders.riderId)));

/** Recounts everything from the orders and offers themselves; the counters are what is being checked. */
async function expectConsistent(): Promise<void> {
  const riderProblems = await pool.query(`
    SELECT * FROM (
      SELECT r.id, r.capacity, r.pending_offers, r.active_orders,
        (SELECT count(*) FROM offers o WHERE o.rider_id = r.id AND o.status = 'PENDING') AS real_pending,
        (SELECT count(*) FROM orders x WHERE x.rider_id = r.id AND x.status IN ('READY', 'PICKED_UP')) AS real_active
      FROM riders r) t
    WHERE pending_offers <> real_pending OR active_orders <> real_active OR real_pending + real_active > capacity`);
  expect(riderProblems.rows).toEqual([]);

  const orderProblems = await pool.query(`
    SELECT * FROM (
      SELECT x.id, x.status, x.rider_id,
        (SELECT count(*) FROM offers o WHERE o.order_id = x.id AND o.status = 'ACCEPTED') AS accepted,
        (SELECT count(*) FROM offers o WHERE o.order_id = x.id AND o.status = 'PENDING') AS pending,
        (SELECT o.rider_id FROM offers o WHERE o.order_id = x.id AND o.status = 'ACCEPTED' LIMIT 1) AS accepted_by
      FROM orders x) t
    WHERE accepted + pending > 1
       OR rider_id IS DISTINCT FROM accepted_by
       OR (pending > 0 AND status <> 'READY')`);
  expect(orderProblems.rows).toEqual([]);
}

it('50 parallel accepts of one offer give exactly one 200', async () => {
  const rider = await riderAt(CENTRE);
  const order = await seedOrder({ status: 'READY' });
  await dispatchOrder(order.id);
  const offer = await pendingFor(order.id);

  const answers = await Promise.all(times(50, () => accept(offer)));

  const codes = answers.map((r) => (r.statusCode === 200 ? 'OK' : r.json().error.code));
  expect(codes.filter((c) => c === 'OK')).toHaveLength(1);
  expect(codes.filter((c) => c === 'OFFER_ALREADY_ACCEPTED')).toHaveLength(49);
  expect((await orderRow(order.id)).riderId).toBe(rider);
  await expectConsistent();
});

it('20 parallel dispatches of one order give one pending offer', async () => {
  for (let i = 0; i < 5; i++) await riderAt(offsetPoint(CENTRE, 0.5 + i * 0.3, i * 70));
  const order = await seedOrder({ status: 'READY' });

  const results = await Promise.all(times(20, () => dispatchOrder(order.id)));

  expect(results.filter((r) => r === 'offered')).toHaveLength(1);
  expect(results.filter((r) => r === 'skipped')).toHaveLength(19);
  expect(await pendingOffers()).toHaveLength(1);
  await expectConsistent();
});

it('a dispatcher lets go of a full rider before it waits for the next one, so two cannot deadlock', async () => {
  const [near, far] = [await riderAt(offsetPoint(CENTRE, 0.5, 0), 1), await riderAt(offsetPoint(CENTRE, 1, 0), 1)];
  const order = await seedOrder({ status: 'READY' });
  const [holdsNear, holdsFar] = [await pool.connect(), await pool.connect()];
  const dispatcherWaitsFor = (client: typeof holdsNear) =>
    waitFor(async () => {
      const { rows } = await pool.query(
        'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
        [(client as unknown as { processID: number }).processID],
      );
      return rows.length > 0;
    }, 5_000);
  try {
    // Someone takes the last slot of the near rider while the dispatcher is waiting for it.
    await holdsNear.query('BEGIN');
    await holdsNear.query('UPDATE riders SET capacity = 2, active_orders = 2 WHERE id = $1', [near]);
    await holdsFar.query('BEGIN');
    await holdsFar.query('SELECT 1 FROM riders WHERE id = $1 FOR UPDATE', [far]);
    const dispatching = dispatchOrder(order.id);
    await dispatcherWaitsFor(holdsNear);
    await holdsNear.query('COMMIT');
    await dispatcherWaitsFor(holdsFar);

    // Fails with "could not obtain lock" if the dispatcher still holds the near rider.
    await pool.query('SELECT 1 FROM riders WHERE id = $1 FOR UPDATE NOWAIT', [near]);

    await holdsFar.query('COMMIT');
    expect(await dispatching).toBe('offered');
    expect((await pendingFor(order.id)).riderId).toBe(far);
  } finally {
    holdsNear.release(true);
    holdsFar.release(true);
  }
});

/** Restaurants in different places, so dispatchers want the same riders in a different order. */
async function seedCity(riderCount: number, orderCount: number, capacity: number): Promise<string[]> {
  await Promise.all(times(riderCount, (i) => riderAt(offsetPoint(CENTRE, 0.2 + (i % 7) * 0.3, i * 47), capacity)));
  const customerId = (await seedUser('customer')).id;
  const restaurants = await Promise.all(
    times(6, async (i) => {
      const at = offsetPoint(CENTRE, 1, i * 60);
      return { at, id: (await seedUser('restaurant', at)).id };
    }),
  );
  const seeded = await Promise.all(
    times(orderCount, (i) => {
      const { at, id } = restaurants[i % restaurants.length]!;
      return seedOrder({ status: 'READY', customerId, restaurantId: id, pickup: at, drop: offsetPoint(CENTRE, 2, i * 31) });
    }),
  );
  return seeded.map((o) => o.id);
}

describe('60 orders, 20 riders of capacity 2', () => {
  it('dispatched and accepted in parallel: exactly 40 fit, the rest follow when riders deliver', async () => {
    const ids = await seedCity(20, 60, 2);

    const wave = async () => {
      // Every order twice, as if two workers held a job for it, with accepts running alongside.
      const dispatching = Promise.all([...ids, ...ids].map((id) => dispatchOrder(id)));
      const accepting = (async () => {
        for (let i = 0; i < 5; i++) {
          const open = await pendingOffers();
          const answers = await Promise.all([...open, ...open].map(accept));
          expect(answers.every((r) => r.statusCode === 200 || r.statusCode === 409)).toBe(true);
          expect(answers.filter((r) => r.statusCode === 200)).toHaveLength(open.length);
        }
      })();
      await Promise.all([dispatching, accepting]);
      await Promise.all((await pendingOffers()).map(accept));
      await expectConsistent();
    };

    await wave();
    expect(await unassigned()).toBe(20);

    const carried = await db.select().from(orders).where(sql`${orders.riderId} IS NOT NULL`);
    await Promise.all(
      carried.map(async (o) => {
        const rider = { id: o.riderId!, role: 'rider' as const };
        await transitionOrder(o.id, 'PICKED_UP', rider);
        await transitionOrder(o.id, 'DELIVERED', rider);
      }),
    );
    await expectConsistent();
    await wave();
    expect(await unassigned()).toBe(0);
    expect(await db.$count(offers, eq(offers.status, 'ACCEPTED'))).toBe(60);
  });

  it('through the queue with two workers: every rider fills up and nobody goes over', async () => {
    const ids = await seedCity(20, 60, 2);
    const workers = await Promise.all([startDispatchWorker(), startDispatchWorker()]);
    try {
      const started = Date.now();
      await Promise.all(ids.map((id) => enqueueDispatch(id)));
      await waitFor(async () => {
        await Promise.all((await pendingOffers()).map(accept));
        return (await unassigned()) === 20;
      }, 10_000);
      expect(Date.now() - started).toBeLessThan(5_000);
      await expectConsistent();
    } finally {
      await Promise.all(workers.map((w) => w.close()));
    }
    await expectConsistent();
  });
});

describe(`races on one offer, ${REPETITIONS} times`, () => {
  it('accept against cancel', async () => {
    const rider = await riderAt(CENTRE);
    for (let i = 0; i < REPETITIONS; i++) {
      const order = await seedOrder({ status: 'READY' });
      await dispatchOrder(order.id);
      const offer = await pendingFor(order.id);
      const cancel = () => transitionOrder(order.id, 'CANCELLED', { id: order.restaurantId, role: 'restaurant' });

      // Alternate who starts first, so that both outcomes get their chance.
      let answering;
      if (i % 2 === 0) answering = accept(offer);
      const cancelling = cancel();
      answering ??= accept(offer);
      const [answer] = await Promise.all([answering, cancelling]);

      if (answer.statusCode !== 200) expect(answer.json().error.code).toBe('OFFER_NOT_AVAILABLE');
      const after = await orderRow(order.id);
      expect(after.status).toBe('CANCELLED');
      expect(after.riderId).toBe(answer.statusCode === 200 ? rider : null);
      await expectConsistent();
    }
  });

  it('accept against expiry, with the deadline passing in the middle', async () => {
    const rider = await riderAt(CENTRE);
    for (let i = 0; i < REPETITIONS; i++) {
      const order = await seedOrder({ status: 'READY' });
      await dispatchOrder(order.id);
      const offer = await pendingFor(order.id);
      await db
        .update(offers)
        .set({ expiresAt: sql`clock_timestamp() + ${(i % 5) * 2} * interval '1 millisecond'` })
        .where(eq(offers.id, offer.id));

      const [answer, ...expired] = await Promise.all([accept(offer), ...times(4, () => expireOffer(offer.id))]);

      if (answer.statusCode === 200) {
        expect(expired).toEqual([false, false, false, false]);
        expect((await orderRow(order.id)).riderId).toBe(rider);
      } else {
        expect(answer.json().error.code).toBe('OFFER_EXPIRED');
        expect(expired.filter(Boolean).length).toBeLessThanOrEqual(1);
        await expireOffer(offer.id);
        const after = await orderRow(order.id);
        expect(after.riderId).toBeNull();
        expect(after.nextDispatchAt).not.toBeNull();
      }
      await expectConsistent();
      await transitionOrder(order.id, 'CANCELLED', { id: order.restaurantId, role: 'restaurant' });
      await expectConsistent();
    }
  });

  it('two batched offers accepted at the same moment share one batch', async () => {
    await riderAt(CENTRE);
    for (let i = 0; i < REPETITIONS; i++) {
      const pair = [await seedOrder({ status: 'READY' }), await seedOrder({ status: 'READY' })];
      for (const order of pair) await dispatchOrder(order.id);

      const answers = await Promise.all((await pendingOffers()).map(accept));

      expect(answers.map((r) => r.statusCode)).toEqual([200, 200]);
      const [a, b] = await Promise.all(pair.map((o) => orderRow(o.id)));
      expect(a!.batchId).not.toBeNull();
      expect(b!.batchId).toBe(a!.batchId);
      await expectConsistent();
      await Promise.all(pair.map((o) => transitionOrder(o.id, 'CANCELLED', { id: o.restaurantId, role: 'restaurant' })));
    }
  });
});
