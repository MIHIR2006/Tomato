import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.ts';
import { db, pool } from '../../src/db/client.ts';
import { offers, orderEvents, type OrderRow } from '../../src/db/schema.ts';
import { closeDispatchQueue, enqueueDispatch } from '../../src/modules/dispatch/queue.ts';
import { recordLocation } from '../../src/modules/riders/location.ts';
import { bearer, CENTRE, seedOrder, seedRider, seedUser } from '../helpers.ts';

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await closeDispatchQueue();
  await app.close();
});

const reset = () => pool.query('TRUNCATE users, riders, orders, offers, order_events, payment_events CASCADE');
const afterCache = () => new Promise((r) => setTimeout(r, 1_100));
const ago = (s: number, base = Date.now()) => new Date(base - s * 1000);

type OfferValues = Partial<typeof offers.$inferInsert> & { orderId: string; riderId: string };
async function seedOffer(values: OfferValues) {
  const [row] = await db
    .insert(offers)
    .values({ distanceKm: 1.2, expiresAt: new Date(Date.now() + 30_000), ...values })
    .returning();
  return row!;
}

/** An order with a rider the way the system makes one: through an accepted offer. */
async function seedAssigned(riderId: string, status: 'READY' | 'PICKED_UP' | 'DELIVERED' = 'READY') {
  const order = await seedOrder({ status, riderId });
  await seedOffer({ orderId: order.id, riderId, status: 'ACCEPTED' });
  return order;
}

describe('GET /api/ops/invariants', () => {
  let order: OrderRow;
  let delivered: OrderRow;
  let carrier: string;
  let idle: string;

  beforeAll(async () => {
    await reset();
    carrier = (await seedRider(2)).id;
    idle = (await seedRider(2)).id;
    order = await seedAssigned(carrier);
    delivered = await seedAssigned(carrier, 'DELIVERED');
    const offered = await seedOrder({ status: 'READY' });
    await seedOffer({ orderId: offered.id, riderId: idle });
    await pool.query('UPDATE riders SET pending_offers = 1 WHERE id = $1', [idle]);
  });

  const check = async () => {
    await afterCache();
    const res = await app.inject({ url: '/api/ops/invariants' });
    expect(res.statusCode).toBe(200);
    return res.json();
  };
  const failing = async () => {
    const body = await check();
    const names = body.checks.filter((c: { ok: boolean }) => !c.ok).map((c: { name: string }) => c.name);
    expect(body.ok).toBe(names.length === 0);
    return names;
  };

  it('is public and ok on consistent data', async () => {
    const body = await check();
    expect(body.ok).toBe(true);
    expect(body.checks).toHaveLength(7);
    expect(body.totals).toEqual({ orders: 3, assigned: 2, delivered: 1, offers: 3, riders: 2 });
  });

  it('cannot get a second accepted offer at all', async () => {
    await expect(
      pool.query(
        `INSERT INTO offers (order_id, rider_id, status, distance_km, expires_at) VALUES ($1, $2, 'ACCEPTED', 1, now())`,
        [order.id, idle],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('cannot get an unpaid accepted order or a reused idempotency key at all', async () => {
    await expect(pool.query(`UPDATE orders SET payment_status = 'PENDING' WHERE id = $1`, [order.id])).rejects.toMatchObject(
      { code: '23514' },
    );
    await expect(
      pool.query('UPDATE orders SET customer_id = $1, idempotency_key = $2 WHERE id = $3', [
        order.customerId,
        order.idempotencyKey,
        delivered.id,
      ]),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('notices a rider that differs from the accepted offer', async () => {
    await pool.query('UPDATE orders SET rider_id = $1 WHERE id = $2', [idle, delivered.id]);
    expect(await failing()).toEqual(['rider_matches_accepted_offer']);
    await pool.query('UPDATE orders SET rider_id = $1 WHERE id = $2', [carrier, delivered.id]);
  });

  it('notices a wrong active_orders counter', async () => {
    await pool.query('UPDATE riders SET active_orders = 2 WHERE id = $1', [carrier]);
    expect(await failing()).toEqual(['active_orders_counter_matches']);
    await pool.query('UPDATE riders SET active_orders = 1 WHERE id = $1', [carrier]);
  });

  it('notices a wrong pending_offers counter', async () => {
    await pool.query('UPDATE riders SET pending_offers = 0 WHERE id = $1', [idle]);
    expect(await failing()).toEqual(['pending_offers_counter_matches']);
    await pool.query('UPDATE riders SET pending_offers = 1 WHERE id = $1', [idle]);
    expect(await failing()).toEqual([]);
  });

  it('notices a rider over capacity, which needs a lying counter to happen at all', async () => {
    await seedAssigned(carrier);
    // With truthful counters the CHECK refuses the state.
    await expect(pool.query('UPDATE riders SET capacity = 1 WHERE id = $1', [carrier])).rejects.toMatchObject({
      code: '23514',
    });
    await pool.query('UPDATE riders SET capacity = 1, active_orders = 1 WHERE id = $1', [carrier]);
    expect(await failing()).toEqual(['rider_within_capacity', 'active_orders_counter_matches']);
  });
});

describe('GET /api/ops/dispatch-stats', () => {
  beforeAll(async () => {
    await reset();
    const base = Date.now();
    const riders = [(await seedRider(10)).id, (await seedRider(10)).id];
    const ready = (orderId: string, at: Date) =>
      db.insert(orderEvents).values({ orderId, type: 'STATUS_CHANGED', fromStatus: 'ACCEPTED', toStatus: 'READY', at });

    for (let i = 1; i <= 4; i++) {
      const readyAt = ago(100, base);
      const order = await seedOrder({
        status: 'READY',
        riderId: riders[0],
        overrides: { assignedAt: ago(100 - i * 10, base), readyAt },
      });
      await ready(order.id, readyAt);
      await seedOffer({ orderId: order.id, riderId: riders[0]!, status: 'ACCEPTED', createdAt: ago(100 - i, base) });
      if (i === 1) await seedOffer({ orderId: order.id, riderId: riders[1]!, status: 'EXPIRED', createdAt: ago(99, base) });
      if (i === 2) await seedOffer({ orderId: order.id, riderId: riders[1]!, status: 'REJECTED', createdAt: ago(98, base) });
    }
    const waiting = await seedOrder({ status: 'READY' });
    await ready(waiting.id, ago(5, base));
    const old = await seedOrder({ status: 'READY' });
    await ready(old.id, ago(7_200, base));

    await recordLocation(riders[0]!, CENTRE);
    await enqueueDispatch(waiting.id);
    await enqueueDispatch(old.id);
  });

  it('computes timings and shares for the window', async () => {
    const res = await app.inject({ url: '/api/ops/dispatch-stats?minutes=15' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      window_minutes: 15,
      orders_ready: 5,
      orders_offered: 4,
      orders_assigned: 4,
      seconds_to_first_offer: { p50: 2.5, p95: 3.85, max: 4 },
      seconds_to_assignment: { p50: 25, p95: 38.5, max: 40 },
      offers: 6,
      offers_per_assignment: 1.5,
      expired_share: 0.167,
      rejected_share: 0.167,
      waiting_orders: 2,
      online_riders: 1,
      dispatch_queue_depth: 2,
    });
  });

  it('widens with the window and rejects values out of bounds', async () => {
    const day = await app.inject({ url: '/api/ops/dispatch-stats?minutes=1440' });
    expect(day.json().orders_ready).toBe(6);
    for (const minutes of [0, 1441, 'x']) {
      const res = await app.inject({ url: `/api/ops/dispatch-stats?minutes=${minutes}` });
      expect(res.statusCode).toBe(400);
    }
  });
});

describe('GET /api/orders/:id/dispatch', () => {
  let order: OrderRow;
  let customer: { id: string; role: 'customer' | 'restaurant' | 'rider' | 'admin' };
  let taker: string;
  let silent: string;
  const get = (actor: Parameters<App['signToken']>[0], id = order.id) =>
    app.inject({ url: `/api/orders/${id}/dispatch`, headers: bearer(app.signToken(actor)) });

  beforeAll(async () => {
    await reset();
    customer = await seedUser('customer');
    silent = (await seedRider()).id;
    taker = (await seedRider()).id;
    order = await seedOrder({ status: 'READY', customerId: customer.id, riderId: taker });
    const t = Date.now() - 60_000;
    await seedOffer({
      orderId: order.id,
      riderId: silent,
      status: 'EXPIRED',
      distanceKm: 0.4,
      createdAt: new Date(t),
      expiresAt: new Date(t + 30_000),
      reason: { surge: 1, batched_with: randomUUID() },
    });
    await seedOffer({
      orderId: order.id,
      riderId: taker,
      status: 'ACCEPTED',
      distanceKm: 1.23,
      createdAt: new Date(t + 31_000),
      respondedAt: new Date(t + 35_000),
    });
  });

  it('explains the assignment to the customer without naming the other rider or order', async () => {
    const res = await get(customer);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.summary).toBe(
      'Offered to 2 riders. The first, 0.4 km away, did not answer in 30 s; the second, 1.2 km away, accepted after 4 s.',
    );
    expect(body.offers.map((o: { rider_id: string }) => o.rider_id)).toEqual([silent.slice(0, 8), taker]);
    expect(body.offers[0]).toMatchObject({ outcome: 'EXPIRED', seconds_to_answer: null, reason: { batched: true } });
    expect(body.offers[0].reason).not.toHaveProperty('batched_with');
    expect(body.offers[1]).toMatchObject({ outcome: 'ACCEPTED', seconds_to_answer: 4, distance_km: 1.23 });
  });

  it('gives an admin full ids', async () => {
    const res = await get({ id: randomUUID(), role: 'admin' });
    expect(res.json().offers[0].rider_id).toBe(silent);
  });

  it('refuses strangers, anonymous callers and unknown orders', async () => {
    expect((await get(await seedUser('customer'))).statusCode).toBe(403);
    expect((await app.inject({ url: `/api/orders/${order.id}/dispatch` })).statusCode).toBe(401);
    expect((await get(customer, randomUUID())).statusCode).toBe(404);
  });
});

describe('GET /metrics', () => {
  it('is valid Prometheus text with route patterns, never raw URLs', async () => {
    await app.inject({ url: '/health' });
    await app.inject({ url: `/api/orders/${randomUUID()}/dispatch` });
    await app.inject({ url: `/nothing/${randomUUID()}` });
    const res = await app.inject({ url: '/metrics' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain; version=0.0.4');

    const sample = /^[a-zA-Z_:][\w:]*(\{[a-zA-Z_]\w*="(\\.|[^"\\\n])*"(,[a-zA-Z_]\w*="(\\.|[^"\\\n])*")*\})? (-?\d+(\.\d+)?(e-?\d+)?)$/;
    expect(res.body.endsWith('\n')).toBe(true);
    for (const line of res.body.trimEnd().split('\n')) {
      if (!line.startsWith('# HELP ') && !line.startsWith('# TYPE ')) expect(line).toMatch(sample);
    }
    expect(res.body).toContain('http_requests_total{method="GET",route="/health",status="2xx"}');
    expect(res.body).toContain('route="/api/orders/:id/dispatch",status="4xx"');
    expect(res.body).toContain('route="unmatched"');
    expect(res.body).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    for (const name of ['tomato_orders{status="READY"}', 'tomato_offers{status="ACCEPTED"}', 'tomato_orders_waiting ',
      'tomato_riders_online ', 'tomato_dispatch_queue_depth ', 'process_uptime_seconds ']) {
      expect(res.body).toContain(name);
    }
  });
});
