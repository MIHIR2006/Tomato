import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../../src/app.ts';
import { db } from '../../src/db/client.ts';
import { offers, orders, riders, users, type OrderStatus, type Role } from '../../src/db/schema.ts';
import { orderChannel, type OrderChangedMessage } from '../../src/lib/events.ts';
import { enqueueDispatch } from '../../src/modules/dispatch/queue.ts';
import {
  applyPayment,
  getOrder,
  getOrderEvents,
  getOrderFor,
  transitionOrder,
} from '../../src/modules/orders/service.ts';
import { createRedis } from '../../src/redis.ts';
import { bearer, seedOrder, seedRider, seedUser, waitFor } from '../helpers.ts';

// Only watched: whether an order is queued matters here, what the worker does with it does not.
vi.mock('../../src/modules/dispatch/queue.ts', async (original) => ({
  ...(await original<object>()),
  enqueueDispatch: vi.fn(async () => {}),
}));

type Who = { id: string; role: Role };
let app: App;
let customer: Who;
let restaurant: Who;
let admin: Who;

beforeAll(async () => {
  app = await buildApp();
  [customer, restaurant, admin] = await Promise.all([seedUser('customer'), seedUser('restaurant'), seedUser('admin')]);
});
afterAll(() => app?.close());
beforeEach(() => void vi.mocked(enqueueDispatch).mockClear());

const as = (who: Who) => bearer(app.signToken(who));

function create(body: unknown, key: string = randomUUID(), who = customer) {
  return app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { ...as(who), 'idempotency-key': key },
    payload: body as object,
  });
}
const setStatus = (id: string, status: string, who: Who, reason?: string) =>
  app.inject({ method: 'POST', url: `/api/orders/${id}/status`, headers: as(who), payload: { status, reason } });
const read = (id: string, who: Who) => app.inject({ url: `/api/orders/${id}`, headers: as(who) });

const body = () => ({
  restaurant_id: restaurant.id,
  items: [
    { name: 'Dosa', quantity: 2, price: 80.1 },
    { name: 'Chai', quantity: 3, price: 20.2 },
  ],
  dropoff: { lat: 12.98, lng: 77.6, address: '12 MG Road' },
});

const seed = (status: OrderStatus, over: Parameters<typeof seedOrder>[0] = {}) =>
  seedOrder({ status, customerId: customer.id, restaurantId: restaurant.id, ...over });

async function load(riderId: string) {
  const [r] = await db.select().from(riders).where(eq(riders.id, riderId));
  return { active: r!.activeOrders, pending: r!.pendingOffers };
}

async function seedPendingOffer(orderId: string, riderId: string) {
  const [offer] = await db
    .insert(offers)
    .values({ orderId, riderId, distanceKm: 1, expiresAt: new Date(Date.now() + 30_000) })
    .returning();
  await db.update(riders).set({ pendingOffers: sql`${riders.pendingOffers} + 1` }).where(eq(riders.id, riderId));
  return offer!;
}

const pay = (orderId: string, amount: number) =>
  db.transaction((tx) => applyPayment(tx, { orderId, amount, eventId: `evt_${randomUUID()}` }));

const codes = (res: { statusCode: number; json(): { error?: { code: string } } }) =>
  `${res.statusCode} ${res.json().error?.code ?? 'OK'}`;

const eventTypes = async (orderId: string) => (await getOrderEvents(orderId)).map((e) => e.type);

describe('POST /api/orders', () => {
  it('creates a PLACED order with a total computed on the server', async () => {
    const res = await create(body());
    expect(res.statusCode).toBe(201);
    expect(res.headers['idempotent-replayed']).toBeUndefined();
    expect(res.json()).toMatchObject({
      id: expect.any(String),
      status: 'PLACED',
      payment_status: 'PENDING',
      total: 220.8,
      customer_id: customer.id,
      restaurant_id: restaurant.id,
      rider_id: null,
      dropoff: { lat: 12.98, lng: 77.6, address: '12 MG Road' },
    });
  });

  it('accepts aliases, the default price and the saved drop point', async () => {
    const res = await create({ restaurantId: restaurant.id, items: [{ menu_item_id: 'm1', qty: 2 }] });
    expect(res.statusCode).toBe(201);
    const saved = (await db.select().from(users).where(eq(users.id, customer.id)))[0]!;
    expect(res.json()).toMatchObject({
      total: 200,
      items: [{ name: 'm1', quantity: 2, price: 100 }],
      dropoff: { lat: saved.lat, lng: saved.lng, address: null },
    });
    const text = await create({ ...body(), dropoff: undefined, delivery_address: 'Flat 4' });
    expect(text.json().dropoff).toEqual({ lat: saved.lat, lng: saved.lng, address: 'Flat 4' });
  });

  it('needs a drop point from somewhere', async () => {
    const homeless = await seedUser('customer');
    await db.update(users).set({ lat: null, lng: null }).where(eq(users.id, homeless.id));
    const res = await create({ ...body(), dropoff: undefined }, randomUUID(), homeless);
    expect(codes(res)).toBe('400 DROPOFF_REQUIRED');
  });

  it('rejects bad input with one error format', async () => {
    const res = await create({ ...body(), items: [{ name: 'Dosa', quantity: 0, price: 5 }] });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({
      code: 'VALIDATION_ERROR',
      request_id: expect.any(String),
      details: [{ path: 'items.0.quantity', message: expect.any(String) }],
    });
    expect((await create({})).statusCode).toBe(400);
    expect((await create({ ...body(), restaurant_id: 'nope' })).statusCode).toBe(400);
  });

  it('needs an Idempotency-Key of at most 200 characters', async () => {
    const send = (headers: Record<string, string>) =>
      app.inject({ method: 'POST', url: '/api/orders', headers: { ...as(customer), ...headers }, payload: body() });
    expect(codes(await send({}))).toBe('400 IDEMPOTENCY_KEY_REQUIRED');
    expect(codes(await send({ 'idempotency-key': '' }))).toBe('400 IDEMPOTENCY_KEY_REQUIRED');
    expect(codes(await send({ 'idempotency-key': 'k'.repeat(201) }))).toBe('400 IDEMPOTENCY_KEY_REQUIRED');
    expect((await send({ 'idempotency-key': `${randomUUID()}${'k'.repeat(164)}` })).statusCode).toBe(201);
  });

  it('is for signed-in customers and existing restaurants', async () => {
    const anonymous = await app.inject({ method: 'POST', url: '/api/orders', payload: body() });
    expect(codes(anonymous)).toBe('401 UNAUTHORIZED');
    expect(codes(await create(body(), randomUUID(), restaurant))).toBe('403 FORBIDDEN');
    expect(codes(await create({ ...body(), restaurant_id: randomUUID() }))).toBe('404 NOT_FOUND');
    expect(codes(await create({ ...body(), restaurant_id: customer.id }))).toBe('404 NOT_FOUND');
    expect(codes(await create(body(), randomUUID(), { id: randomUUID(), role: 'customer' }))).toBe('401 UNAUTHORIZED');
  });

  it('replays the same key and body, in whatever spelling', async () => {
    const key = randomUUID();
    const original = await create(body(), key);
    const { restaurant_id, items, dropoff } = body();
    const again = await create({ location: dropoff, restaurantId: restaurant_id.toUpperCase(), items }, key);
    expect(again.statusCode).toBe(200);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.json()).toEqual(original.json());
  });

  it('refuses the same key with another body', async () => {
    const key = randomUUID();
    await create(body(), key);
    expect(codes(await create({ ...body(), items: [{ name: 'Idli' }] }, key))).toBe('409 IDEMPOTENCY_KEY_REUSED');
    expect(codes(await create({ ...body(), dropoff: { lat: 12.98, lng: 77.6 } }, key))).toBe('409 IDEMPOTENCY_KEY_REUSED');
  });

  it('keeps the keys of two customers apart', async () => {
    const key = randomUUID();
    const mine = await create(body(), key);
    const theirs = await create(body(), key, await seedUser('customer'));
    expect(theirs.statusCode).toBe(201);
    expect(theirs.json().id).not.toBe(mine.json().id);
  });

  it('creates one order out of 50 parallel requests with one key', async () => {
    const key = randomUUID();
    const all = await Promise.all(Array.from({ length: 50 }, () => create(body(), key)));
    expect(all.map((r) => r.statusCode).sort()).toEqual([...Array(49).fill(200), 201]);
    expect(new Set(all.map((r) => r.json().id)).size).toBe(1);
    expect(await db.$count(orders, eq(orders.idempotencyKey, key))).toBe(1);
    expect(await eventTypes(all[0]!.json().id)).toEqual(['STATUS_CHANGED']);
  });

  it('creates one order when parallel requests with one key disagree on the body', async () => {
    const key = randomUUID();
    const all = await Promise.all(
      Array.from({ length: 20 }, (_, i) => create({ ...body(), items: [{ name: `v${i % 2}` }] }, key)),
    );
    expect(all.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(all.filter((r) => r.statusCode === 200)).toHaveLength(9);
    expect(all.filter((r) => r.statusCode === 409)).toHaveLength(10);
    expect(await db.$count(orders, eq(orders.idempotencyKey, key))).toBe(1);
  });
});

describe('GET /api/orders', () => {
  it('shows an order with ETA and timeline to its parties and admin only', async () => {
    const rider = await seedRider();
    const { id } = await seed('READY', { riderId: rider.id });
    for (const who of [customer, restaurant, rider, admin]) {
      const res = await read(id, who);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id, status: 'READY', total: 250, rider_id: rider.id, timeline: [] });
      expect(res.json().eta.eta_minutes).toBeGreaterThan(0);
    }
    for (const role of ['customer', 'restaurant', 'rider'] as const) {
      expect(codes(await read(id, { id: randomUUID(), role }))).toBe('403 FORBIDDEN');
    }
  });

  it('has a timeline, and no ETA once the order is over', async () => {
    const { id } = (await create(body())).json();
    await setStatus(id, 'CANCELLED', customer);
    const { eta, timeline } = (await read(id, customer)).json();
    expect(eta).toBeNull();
    expect(timeline).toEqual([
      { type: 'STATUS_CHANGED', from_status: null, to_status: 'PLACED', actor_role: 'customer', at: expect.any(String) },
      { type: 'STATUS_CHANGED', from_status: 'PLACED', to_status: 'CANCELLED', actor_role: 'customer', at: expect.any(String) },
    ]);
  });

  it('answers 401, 400 and 404', async () => {
    expect((await app.inject({ url: `/api/orders/${randomUUID()}` })).statusCode).toBe(401);
    expect(codes(await read('123', customer))).toBe('400 VALIDATION_ERROR');
    expect(codes(await read(randomUUID(), customer))).toBe('404 NOT_FOUND');
    expect(codes(await read(randomUUID(), admin))).toBe('404 NOT_FOUND');
  });

  it('lists only your own orders, newest first', async () => {
    const [me, other] = await Promise.all([seedUser('customer'), seedUser('customer')]);
    const mine: string[] = [];
    for (const key of ['a', 'b', 'c']) mine.unshift((await create(body(), key, me)).json().id);
    await create(body(), 'a', other);
    await setStatus(mine[0]!, 'CANCELLED', me);
    const list = async (query: string, who = me) => {
      const res = await app.inject({ url: `/api/orders${query}`, headers: as(who) });
      return res.json().orders.map((o: { id: string }) => o.id);
    };
    expect(await list('')).toEqual(mine);
    expect(await list('?limit=2')).toEqual(mine.slice(0, 2));
    expect(await list('?status=placed')).toEqual(mine.slice(1));
    expect(await list('?limit=1', admin)).toHaveLength(1);
    expect((await app.inject({ url: '/api/orders?limit=500', headers: as(me) })).statusCode).toBe(400);
  });
});

describe('POST /api/orders/:id/status', () => {
  it('walks the whole way and keeps the rider counters right', async () => {
    const rider = await seedRider();
    const { id, total } = (await create(body())).json();
    expect(codes(await setStatus(id, 'ACCEPTED', restaurant))).toBe('409 PAYMENT_REQUIRED');
    await pay(id, total);

    const ready = await setStatus(id, 'ready', restaurant);
    expect(ready.json()).toMatchObject({ status: 'READY', ready_at: expect.any(String) });
    expect((await getOrder(id))!.nextDispatchAt).toBeInstanceOf(Date);
    expect(enqueueDispatch).toHaveBeenCalledExactlyOnceWith(id);

    expect(codes(await setStatus(id, 'PICKED_UP', rider))).toBe('403 FORBIDDEN');
    expect(codes(await setStatus(id, 'PICKED_UP', admin))).toBe('409 NO_RIDER_ASSIGNED');
    await db.update(orders).set({ riderId: rider.id, nextDispatchAt: null }).where(eq(orders.id, id));
    await db.update(riders).set({ activeOrders: 1 }).where(eq(riders.id, rider.id));

    expect((await setStatus(id, 'PICKED_UP', rider)).json().status).toBe('PICKED_UP');
    expect(await load(rider.id)).toEqual({ active: 1, pending: 0 });
    expect((await setStatus(id, 'DELIVERED', rider)).json()).toMatchObject({ status: 'DELIVERED', rider_id: rider.id });
    expect(await load(rider.id)).toEqual({ active: 0, pending: 0 });

    const o = (await getOrder(id))!;
    const times = [o.createdAt, o.acceptedAt, o.readyAt, o.pickedUpAt, o.deliveredAt].map((d) => d!.getTime());
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect((await getOrderEvents(id)).filter((e) => e.type === 'STATUS_CHANGED').map((e) => e.toStatus)).toEqual([
      'PLACED',
      'ACCEPTED',
      'READY',
      'PICKED_UP',
      'DELIVERED',
    ]);
  });

  it('rejects illegal moves with the legal ones listed, and changes nothing', async () => {
    const { id } = await seed('PLACED');
    const res = await setStatus(id, 'DELIVERED', restaurant);
    expect(codes(res)).toBe('409 ILLEGAL_TRANSITION');
    expect(res.json().error.details).toEqual({ from: 'PLACED', to: 'DELIVERED', allowed: ['ACCEPTED', 'CANCELLED'] });
    expect(await getOrder(id)).toMatchObject({ status: 'PLACED' });
    expect(await eventTypes(id)).toEqual([]);

    const done = await seed('DELIVERED', { riderId: (await seedRider()).id });
    expect(codes(await setStatus(done.id, 'CANCELLED', admin))).toBe('409 ILLEGAL_TRANSITION');
    expect(codes(await setStatus(done.id, 'DELIVERED', admin))).toBe('409 ILLEGAL_TRANSITION');
  });

  it('checks the caller and the input', async () => {
    const { id } = await seed('ACCEPTED');
    expect(codes(await setStatus(id, 'READY', customer))).toBe('403 FORBIDDEN');
    expect(codes(await setStatus(id, 'READY', await seedUser('restaurant')))).toBe('403 FORBIDDEN');
    expect(codes(await setStatus(id, 'CANCELLED', await seedUser('customer')))).toBe('403 FORBIDDEN');
    expect(codes(await setStatus(id, 'COOKING', restaurant))).toBe('400 VALIDATION_ERROR');
    expect(codes(await setStatus(randomUUID(), 'READY', restaurant))).toBe('404 NOT_FOUND');
    const anonymous = await app.inject({ method: 'POST', url: `/api/orders/${id}/status`, payload: { status: 'READY' } });
    expect(anonymous.statusCode).toBe(401);
  });

  it('lets a restaurant acknowledge a paid order, once', async () => {
    const { id } = await seed('ACCEPTED');
    const acks = await Promise.all([1, 2, 3].map(() => setStatus(id, 'ACCEPTED', restaurant)));
    expect(acks.map((r) => `${r.statusCode} ${r.json().status}`)).toEqual(Array(3).fill('200 ACCEPTED'));
    const ackedAt = (await getOrder(id))!.restaurantAckAt;
    expect(ackedAt).toBeInstanceOf(Date);
    await setStatus(id, 'ACCEPTED', restaurant);
    expect((await getOrder(id))!.restaurantAckAt).toEqual(ackedAt);
    expect(await eventTypes(id)).toEqual(['RESTAURANT_ACKNOWLEDGED']);
    expect(codes(await setStatus(id, 'ACCEPTED', admin))).toBe('409 ILLEGAL_TRANSITION');
  });

  it('publishes the change after commit', async () => {
    const { id } = await seed('ACCEPTED');
    const sub = createRedis();
    const seen: Array<OrderChangedMessage & { stored: OrderStatus }> = [];
    sub.on('message', async (_channel, raw) => {
      const msg = JSON.parse(raw) as OrderChangedMessage;
      seen.push({ ...msg, stored: (await getOrder(id))!.status });
    });
    await sub.subscribe(orderChannel(id));
    await setStatus(id, 'READY', restaurant);
    await waitFor(async () => seen.length > 0);
    expect(seen).toMatchObject([{ order_id: id, status: 'READY', rider_id: null, stored: 'READY' }]);
    sub.disconnect();
  });
});

describe('cancelling', () => {
  it('an unpaid order needs no refund', async () => {
    const { id } = await seed('PLACED');
    const res = await setStatus(id, 'canceled', customer, 'changed my mind');
    expect(res.json()).toMatchObject({
      status: 'CANCELLED',
      payment_status: 'PENDING',
      cancel_reason: 'changed my mind',
      cancelled_at: expect.any(String),
    });
  });

  it('a paid order is refunded', async () => {
    const { id } = await seed('ACCEPTED');
    expect((await setStatus(id, 'CANCELLED', customer)).json()).toMatchObject({
      status: 'CANCELLED',
      payment_status: 'REFUND_PENDING',
    });
  });

  it('with a pending offer cancels it and frees the reserved slot once', async () => {
    const rider = await seedRider();
    const { id } = await seed('READY');
    const offer = await seedPendingOffer(id, rider.id);
    expect(codes(await setStatus(id, 'CANCELLED', customer))).toBe('403 FORBIDDEN');
    expect(await load(rider.id)).toEqual({ active: 0, pending: 1 });

    const both = await Promise.all([setStatus(id, 'CANCELLED', restaurant), setStatus(id, 'CANCELLED', admin)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(await load(rider.id)).toEqual({ active: 0, pending: 0 });
    const [after] = await db.select().from(offers).where(eq(offers.id, offer.id));
    expect(after).toMatchObject({ status: 'CANCELLED', respondedAt: expect.any(Date) });
    expect(await getOrder(id)).toMatchObject({ status: 'CANCELLED', nextDispatchAt: null, riderId: null });
  });

  it('with an assigned rider frees the slot, keeps rider_id and leaves other offers alone', async () => {
    const rider = await seedRider(3);
    const { id } = await seed('READY', { riderId: rider.id });
    const other = await seed('READY');
    await seedPendingOffer(other.id, rider.id);
    expect(await load(rider.id)).toEqual({ active: 1, pending: 1 });
    expect((await setStatus(id, 'CANCELLED', restaurant)).json()).toMatchObject({ status: 'CANCELLED', rider_id: rider.id });
    expect(await load(rider.id)).toEqual({ active: 0, pending: 1 });
    expect(await db.$count(offers, and(eq(offers.orderId, other.id), eq(offers.status, 'PENDING')))).toBe(1);
  });
});

describe('parallel transitions', () => {
  it('customer cancel against READY has one winner', async () => {
    for (let i = 0; i < 15; i++) {
      const { id } = await seed('ACCEPTED');
      const [cancel, ready] = await Promise.all([setStatus(id, 'CANCELLED', customer), setStatus(id, 'READY', restaurant)]);
      const { status } = (await getOrder(id))!;
      if (status === 'CANCELLED') expect([codes(cancel), codes(ready)]).toEqual(['200 OK', '409 ILLEGAL_TRANSITION']);
      else expect([status, codes(cancel), codes(ready)]).toEqual(['READY', '403 FORBIDDEN', '200 OK']);
      expect(await eventTypes(id)).toEqual(['STATUS_CHANGED']);
    }
  });

  it('cancel against pickup has one winner and frees the slot only when cancelled', async () => {
    for (let i = 0; i < 15; i++) {
      const rider = await seedRider();
      const { id } = await seed('READY', { riderId: rider.id });
      const both = await Promise.all([setStatus(id, 'PICKED_UP', rider), setStatus(id, 'CANCELLED', restaurant)]);
      expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      const { status } = (await getOrder(id))!;
      expect(await load(rider.id)).toEqual({ active: status === 'CANCELLED' ? 0 : 1, pending: 0 });
    }
  });

  it('DELIVERED sent many times frees one slot', async () => {
    const rider = await seedRider(2);
    const [first] = await Promise.all([seed('PICKED_UP', { riderId: rider.id }), seed('PICKED_UP', { riderId: rider.id })]);
    expect(await load(rider.id)).toEqual({ active: 2, pending: 0 });
    const all = await Promise.all(Array.from({ length: 10 }, () => setStatus(first.id, 'DELIVERED', rider)));
    expect(all.map((r) => r.statusCode).sort()).toEqual([200, ...Array(9).fill(409)]);
    expect(await load(rider.id)).toEqual({ active: 1, pending: 0 });
  });

  it('orders of one rider can finish at the same time without deadlock', async () => {
    const rider = await seedRider(10);
    const carried = await Promise.all(Array.from({ length: 10 }, () => seed('PICKED_UP', { riderId: rider.id })));
    const all = await Promise.all(carried.map((o) => setStatus(o.id, 'DELIVERED', rider)));
    expect(all.map((r) => r.statusCode)).toEqual(Array(10).fill(200));
    expect(await load(rider.id)).toEqual({ active: 0, pending: 0 });
  });
});

describe('applyPayment', () => {
  it('pays and accepts in one step, with a promise', async () => {
    const { id } = await seed('PLACED', { overrides: { promisedAt: null } });
    const before = Date.now();
    const { order, changed } = await pay(id, 250);
    expect(changed).toBe(true);
    expect(order).toMatchObject({ status: 'ACCEPTED', paymentStatus: 'PAID', acceptedAt: expect.any(Date), restaurantAckAt: null });
    expect(order.promisedAt!.getTime()).toBeGreaterThan(before + 10 * 60_000);
    expect(await eventTypes(id)).toEqual(['PAYMENT_SUCCEEDED', 'STATUS_CHANGED']);
  });

  it('works after a failed attempt', async () => {
    const { id } = await seed('PLACED', { overrides: { paymentStatus: 'FAILED' } });
    expect((await pay(id, 250)).order).toMatchObject({ status: 'ACCEPTED', paymentStatus: 'PAID' });
  });

  it('refuses a wrong amount and an unknown order', async () => {
    const { id } = await seed('PLACED', { total: 220.8 });
    await expect(pay(id, 220.79)).rejects.toMatchObject({ statusCode: 422, code: 'AMOUNT_MISMATCH' });
    expect(await getOrder(id)).toMatchObject({ status: 'PLACED', paymentStatus: 'PENDING' });
    await expect(pay(randomUUID(), 1)).rejects.toMatchObject({ statusCode: 404 });
    expect((await pay(id, 220.8)).changed).toBe(true);
  });

  it('counts parallel payments once', async () => {
    const { id } = await seed('PLACED');
    const all = await Promise.all(Array.from({ length: 10 }, () => pay(id, 250)));
    expect(all.filter((r) => r.changed)).toHaveLength(1);
    expect(await eventTypes(id)).toEqual(['PAYMENT_SUCCEEDED', 'STATUS_CHANGED']);
  });

  it('marks a cancelled order for refund and leaves it cancelled', async () => {
    const { id } = await seed('PLACED');
    await transitionOrder(id, 'CANCELLED', customer);
    expect(await pay(id, 250)).toMatchObject({ changed: true, order: { status: 'CANCELLED', paymentStatus: 'REFUND_PENDING' } });
    expect((await pay(id, 250)).changed).toBe(false);
  });

  it('racing with a cancel always ends cancelled and refunded', async () => {
    for (let i = 0; i < 15; i++) {
      const { id } = await seed('PLACED');
      await Promise.all([pay(id, 250), transitionOrder(id, 'CANCELLED', customer)]);
      expect(await getOrder(id)).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUND_PENDING' });
    }
  });

  it('is undone with the transaction of the caller', async () => {
    const { id } = await seed('PLACED');
    const failing = db.transaction(async (tx) => {
      await applyPayment(tx, { orderId: id, amount: 250, eventId: 'evt_x' });
      throw new Error('later failure');
    });
    await expect(failing).rejects.toThrow('later failure');
    expect(await getOrder(id)).toMatchObject({ status: 'PLACED', paymentStatus: 'PENDING' });
    expect(await eventTypes(id)).toEqual([]);
  });
});

describe('getOrderFor', () => {
  it('separates missing from forbidden', async () => {
    const { id } = await seed('PLACED');
    await expect(getOrderFor(randomUUID(), customer)).rejects.toMatchObject({ statusCode: 404 });
    await expect(getOrderFor(id, await seedUser('customer'))).rejects.toMatchObject({ statusCode: 403 });
    expect((await getOrderFor(id, admin)).id).toBe(id);
  });
});
