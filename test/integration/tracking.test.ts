import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../../src/app.ts';
import { config } from '../../src/config.ts';
import { db } from '../../src/db/client.ts';
import { orders, type OrderRow } from '../../src/db/schema.ts';
import { orderChannel, publishOrderChanged, riderChannel } from '../../src/lib/events.ts';
import { offsetPoint, type Point } from '../../src/lib/geo.ts';
import { recordLocation } from '../../src/modules/riders/location.ts';
import { closeHub, subscribe } from '../../src/modules/tracking/hub.ts';
import { streamOrder, type TrackMessage } from '../../src/modules/tracking/stream.ts';
import type { Actor } from '../../src/plugins/auth.ts';
import { redis } from '../../src/redis.ts';
import { bearer, CENTRE, seedOrder, seedRider, seedUser, waitFor } from '../helpers.ts';

let app: App;
let base: string;

beforeAll(async () => {
  app = await buildApp();
  base = await app.listen({ port: 0, host: '127.0.0.1' });
});
afterAll(async () => {
  await app.close();
  await closeHub();
});

type Client = {
  res: Response;
  messages: TrackMessage[];
  raw: () => string;
  ended: () => boolean;
  /** First message, among those not returned before, that matches. */
  next: (match?: (m: TrackMessage) => boolean, timeoutMs?: number) => Promise<TrackMessage>;
  close: () => void;
};
const open: Client[] = [];

/** A real HTTP client reading the stream the way the browser would. */
async function track(orderId: string, actor: Actor | null, init: { query?: string; headers?: Record<string, string> } = {}): Promise<Client> {
  const abort = new AbortController();
  const res = await fetch(`${base}/api/orders/${orderId}/track${init.query ?? ''}`, {
    signal: abort.signal,
    headers: { ...(actor ? bearer(app.signToken(actor)) : {}), ...init.headers },
  });
  let text = '';
  let parsed = 0;
  let ended = false;
  let read = 0;
  const messages: TrackMessage[] = [];
  const client: Client = {
    res,
    messages,
    raw: () => text,
    ended: () => ended,
    next: (match = () => true, timeoutMs = 5000) =>
      waitFor(
        async () => {
          while (read < messages.length) {
            const m = messages[read++]!;
            if (match(m)) return m;
          }
          return null;
        },
        timeoutMs,
        10,
      ),
    close: () => abort.abort(),
  };
  open.push(client);
  if (res.headers.get('content-type')?.startsWith('text/event-stream')) {
    void (async () => {
      const decoder = new TextDecoder();
      try {
        for await (const chunk of res.body!) {
          text += decoder.decode(chunk as Uint8Array, { stream: true });
          for (let end = text.indexOf('\n\n', parsed); end >= 0; end = text.indexOf('\n\n', parsed)) {
            const data = text.slice(parsed, end).split('\n').find((l) => l.startsWith('data: '));
            if (data) messages.push(JSON.parse(data.slice(6)) as TrackMessage);
            parsed = end + 2;
          }
        }
      } catch {
        // aborted by the test
      }
      ended = true;
    })();
  }
  return client;
}

afterEach(() => {
  vi.useRealTimers();
  for (const client of open.splice(0)) client.close();
});

const customerOf = (order: OrderRow): Actor => ({ id: order.customerId, role: 'customer' });

/** What the orders and dispatch modules do: commit, then publish. */
async function change(order: OrderRow, patch: Partial<typeof orders.$inferInsert>): Promise<OrderRow> {
  const [row] = await db.update(orders).set(patch).where(eq(orders.id, order.id)).returning();
  await publishOrderChanged(row!);
  return row!;
}

const pingOverHttp = (riderId: string, p: Point) =>
  app.inject({
    method: 'POST',
    url: `/api/riders/${riderId}/location`,
    headers: bearer(app.signToken({ id: riderId, role: 'rider' })),
    payload: p,
  });

const subscribers = async (channel: string) => Number(((await redis.pubsub('NUMSUB', channel)) as [string, number])[1]);

describe('GET /orders/:id/track', () => {
  it('sends headers and a full snapshot at once', async () => {
    const rider = await seedRider();
    const at = offsetPoint(CENTRE, 1, 0);
    await recordLocation(rider.id, at);
    const order = await seedOrder({ status: 'READY', riderId: rider.id });

    const startedAt = Date.now();
    const client = await track(order.id, customerOf(order), { headers: { origin: 'https://app.example' } });
    const snapshot = await client.next();
    expect(Date.now() - startedAt).toBeLessThan(1000);

    expect(client.res.status).toBe(200);
    expect(client.res.headers.get('content-type')).toContain('text/event-stream');
    expect(client.res.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(client.res.headers.get('x-accel-buffering')).toBe('no');
    expect(client.res.headers.get('access-control-allow-origin')).toBe('https://app.example');
    expect(client.raw()).toMatch(/^id: .+\ndata: \{/);
    expect(client.raw()).not.toContain('event:');
    expect(snapshot).toEqual({
      type: 'snapshot',
      order_id: order.id,
      status: 'READY',
      rider: { id: rider.id, ...at, online: true, seen_at: expect.any(String) },
      rider_location: at,
      eta_seconds: expect.any(Number),
      eta_minutes: expect.any(Number),
      eta_at: expect.any(String),
      at: expect.any(String),
    });
  });

  it('shows the rider moving, with an ETA that falls on the way to the customer', async () => {
    const rider = await seedRider();
    const drop = offsetPoint(CENTRE, 3, 90);
    await recordLocation(rider.id, CENTRE);
    const order = await seedOrder({ status: 'PICKED_UP', riderId: rider.id, drop });
    const client = await track(order.id, customerOf(order));
    let last = (await client.next()).eta_seconds!;
    expect(last).toBeGreaterThan(8 * 60);

    for (const km of [2, 1, 0.2]) {
      const p = offsetPoint(drop, km, 270);
      expect((await pingOverHttp(rider.id, p)).statusCode).toBe(200);
      const moved = await client.next((m) => m.type === 'location');
      expect(moved.rider_location).toEqual(p);
      expect(moved.rider).toMatchObject({ id: rider.id, ...p, online: true });
      expect(moved.status).toBe('PICKED_UP');
      expect(moved.eta_seconds!).toBeLessThan(last);
      last = moved.eta_seconds!;
    }
    expect(last).toBeLessThan(3 * 60);
  });

  it('follows the whole order and ends after DELIVERED', async () => {
    const rider = await seedRider();
    await recordLocation(rider.id, offsetPoint(CENTRE, 1, 0));
    const order = await seedOrder();
    const client = await track(order.id, customerOf(order));
    expect(await client.next()).toMatchObject({ type: 'snapshot', status: 'PLACED', rider: null, rider_location: null });

    const now = new Date();
    await change(order, { status: 'ACCEPTED', paymentStatus: 'PAID', acceptedAt: now });
    expect(await client.next()).toMatchObject({ type: 'status', status: 'ACCEPTED', rider: null });
    await change(order, { status: 'READY', readyAt: now });
    expect(await client.next()).toMatchObject({ type: 'status', status: 'READY', rider: null });

    await change(order, { riderId: rider.id, assignedAt: now });
    const assigned = await client.next();
    expect(assigned).toMatchObject({ type: 'status', status: 'READY', rider: { id: rider.id, online: true } });
    expect(assigned.rider_location).not.toBeNull();
    await recordLocation(rider.id, CENTRE);
    expect(await client.next()).toMatchObject({ type: 'location', rider_location: CENTRE });

    await change(order, { status: 'PICKED_UP', pickedUpAt: now });
    expect(await client.next()).toMatchObject({ type: 'status', status: 'PICKED_UP' });
    await change(order, { status: 'DELIVERED', deliveredAt: now });
    expect(await client.next()).toMatchObject({ type: 'status', status: 'DELIVERED', eta_seconds: null, eta_minutes: null, eta_at: null });
    await waitFor(async () => client.ended(), 3000);
    expect(await subscribers(orderChannel(order.id))).toBe(0);
    expect(await subscribers(riderChannel(rider.id))).toBe(0);
  });

  it('ends after CANCELLED', async () => {
    const order = await seedOrder();
    const client = await track(order.id, customerOf(order));
    await client.next();
    await change(order, { status: 'CANCELLED', cancelledAt: new Date() });
    expect(await client.next()).toMatchObject({ type: 'status', status: 'CANCELLED', eta_seconds: null });
    await waitFor(async () => client.ended(), 3000);
  });

  it('keeps every step in order when changes and pings arrive in a burst', async () => {
    const rider = await seedRider();
    const order = await seedOrder({ status: 'READY', riderId: rider.id });
    const client = await track(order.id, customerOf(order));
    await client.next();

    // Not awaiting the client in between: the later messages arrive while the
    // first one is still re-reading the order.
    await change(order, { status: 'PICKED_UP', pickedUpAt: new Date() });
    await recordLocation(rider.id, CENTRE);
    await change(order, { status: 'DELIVERED', deliveredAt: new Date() });
    await waitFor(async () => client.ended(), 5000);
    expect(client.messages.map((m) => `${m.type} ${m.status}`)).toEqual([
      'snapshot READY',
      'status PICKED_UP',
      'location PICKED_UP',
      'status DELIVERED',
    ]);
  });

  it('never misses a change that happens while the client connects', async () => {
    const seeded = await Promise.all(Array.from({ length: 25 }, () => seedOrder()));
    await Promise.all(
      seeded.map(async (order) => {
        const [client] = await Promise.all([
          track(order.id, customerOf(order)),
          change(order, { status: 'ACCEPTED', paymentStatus: 'PAID', acceptedAt: new Date() }),
        ]);
        await client.next((m) => m.status === 'ACCEPTED', 5000);
      }),
    );
  });

  it('switches to a new rider and forgets the old one', async () => {
    const [first, second] = [await seedRider(), await seedRider()];
    await recordLocation(first.id, offsetPoint(CENTRE, 1, 0));
    await recordLocation(second.id, offsetPoint(CENTRE, 2, 0));
    const order = await seedOrder({ status: 'READY', riderId: first.id });
    const client = await track(order.id, customerOf(order));
    expect((await client.next()).rider!.id).toBe(first.id);

    await change(order, { riderId: second.id });
    expect(await client.next()).toMatchObject({ type: 'status', rider: { id: second.id, ...offsetPoint(CENTRE, 2, 0) } });
    expect(await subscribers(riderChannel(second.id))).toBe(1);
    await waitFor(async () => (await subscribers(riderChannel(first.id))) === 0, 3000);

    await recordLocation(first.id, offsetPoint(CENTRE, 5, 0));
    await recordLocation(second.id, CENTRE);
    expect(await client.next()).toMatchObject({ type: 'location', rider: { id: second.id }, rider_location: CENTRE });
  });

  it('serves several viewers from one subscription and releases it with the last', async () => {
    const rider = await seedRider();
    const order = await seedOrder({ status: 'PICKED_UP', riderId: rider.id });
    const customer = await track(order.id, customerOf(order));
    const restaurant = await track(order.id, { id: order.restaurantId, role: 'restaurant' });
    await Promise.all([customer.next(), restaurant.next()]);
    expect(await subscribers(riderChannel(rider.id))).toBe(1);

    customer.close();
    await new Promise((r) => setTimeout(r, 200));
    await recordLocation(rider.id, CENTRE);
    expect(await restaurant.next()).toMatchObject({ type: 'location', rider_location: CENTRE });

    restaurant.close();
    await waitFor(async () => (await subscribers(riderChannel(rider.id))) + (await subscribers(orderChannel(order.id))) === 0, 3000);
  });

  it('releases everything when clients leave while still connecting', async () => {
    const rider = await seedRider();
    const order = await seedOrder({ status: 'READY', riderId: rider.id });
    const headers = bearer(app.signToken(customerOf(order)));
    await Promise.all(
      Array.from({ length: 30 }, (_, i) => {
        const abort = new AbortController();
        setTimeout(() => abort.abort(), i);
        return fetch(`${base}/api/orders/${order.id}/track`, { headers, signal: abort.signal }).catch(() => {});
      }),
    );
    await waitFor(async () => (await subscribers(orderChannel(order.id))) + (await subscribers(riderChannel(rider.id))) === 0, 5000);
    await new Promise((r) => setTimeout(r, 200));
    expect(await subscribers(orderChannel(order.id))).toBe(0);
  });

  it('a finished order gives one snapshot without the rider position, and 204 on reconnect', async () => {
    const rider = await seedRider();
    await recordLocation(rider.id, CENTRE);
    const order = await seedOrder({ status: 'DELIVERED', riderId: rider.id });
    const client = await track(order.id, customerOf(order));
    expect(await client.next()).toMatchObject({ type: 'snapshot', status: 'DELIVERED', rider: { id: rider.id, lat: null }, rider_location: null, eta_seconds: null });
    await waitFor(async () => client.ended(), 3000);

    const seenTheEnd = client.raw().match(/^id: (.+)$/m)![1]!;
    expect((await track(order.id, customerOf(order), { headers: { 'last-event-id': seenTheEnd } })).res.status).toBe(204);
    const missedTheEnd = await track(order.id, customerOf(order), { headers: { 'last-event-id': '4-PICKED_UP' } });
    expect((await missedTheEnd.next()).status).toBe('DELIVERED');
  });
});

describe('access', () => {
  it('needs a token, in the header or as ?token=', async () => {
    const order = await seedOrder();
    const anonymous = await track(order.id, null);
    expect(anonymous.res.status).toBe(401);
    expect(((await anonymous.res.json()) as { error: { code: string } }).error.code).toBe('UNAUTHORIZED');
    expect((await track(order.id, null, { query: '?token=nonsense' })).res.status).toBe(401);

    const viaQuery = await track(order.id, null, { query: `?token=${app.signToken(customerOf(order))}` });
    expect(await viaQuery.next()).toMatchObject({ type: 'snapshot', status: 'PLACED' });
  });

  it('is for the parties to the order and admins', async () => {
    const rider = await seedRider();
    const order = await seedOrder({ status: 'READY', riderId: rider.id });
    const [stranger, otherRider, admin] = [await seedUser('customer'), await seedRider(), await seedUser('admin')];
    expect((await track(order.id, stranger)).res.status).toBe(403);
    expect((await track(order.id, otherRider)).res.status).toBe(403);
    expect((await track(order.id, rider)).res.status).toBe(200);
    expect((await track(order.id, admin)).res.status).toBe(200);
    expect((await track('00000000-0000-4000-8000-000000000000', admin)).res.status).toBe(404);
    expect((await track('not-a-uuid', admin)).res.status).toBe(400);
  });
});

describe('timers', () => {
  it('resends the ETA every 10 s, a heartbeat every 15 s, and recovers from a lost message', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const order = await seedOrder({ status: 'ACCEPTED' });
    const client = await track(order.id, customerOf(order));
    await client.next();

    vi.advanceTimersByTime(10_000);
    expect(await client.next()).toMatchObject({ type: 'eta', status: 'ACCEPTED', eta_seconds: expect.any(Number) });
    expect(client.raw()).not.toContain(': keep-alive');
    vi.advanceTimersByTime(5_000);
    await waitFor(async () => client.raw().includes('\n\n: keep-alive\n\n'), 3000);

    // Changed in the database, but the publish never made it.
    await db.update(orders).set({ status: 'READY', readyAt: new Date() }).where(eq(orders.id, order.id));
    vi.advanceTimersByTime(5_000);
    expect(await client.next()).toMatchObject({ type: 'status', status: 'READY' });

    const running = vi.getTimerCount();
    client.close();
    await waitFor(async () => vi.getTimerCount() === running - 2, 3000);
  });
});

describe('slow clients', () => {
  it('lose positions but no status, and catch up once they read again', async () => {
    const rider = await seedRider();
    const order = await seedOrder({ status: 'READY', riderId: rider.id });
    const chunks: string[] = [];
    let accepting = true;
    const raw = Object.assign(new EventEmitter(), {
      destroyed: false,
      write: (chunk: string) => (chunks.push(chunk), accepting),
      end: () => {},
      destroy: () => {},
    });
    const messages = () => chunks.map((c) => JSON.parse(c.slice(c.indexOf('data: ') + 6)) as TrackMessage);
    streamOrder(raw as unknown as ServerResponse, order, app.log);
    await waitFor(async () => chunks.length === 1);

    accepting = false; // this ping fills the buffer, the next ones have to wait
    await recordLocation(rider.id, offsetPoint(CENTRE, 5, 0));
    await waitFor(async () => chunks.length === 2);
    for (const km of [4, 3, 2]) await recordLocation(rider.id, offsetPoint(CENTRE, km, 0));
    await change(order, { status: 'PICKED_UP', pickedUpAt: new Date() });
    await waitFor(async () => chunks.length === 3);
    expect(messages().map((m) => m.type)).toEqual(['snapshot', 'location', 'status']);
    expect(messages()[2]!.rider_location).toEqual(offsetPoint(CENTRE, 2, 0));

    await recordLocation(rider.id, CENTRE);
    await new Promise((r) => setTimeout(r, 100));
    expect(chunks).toHaveLength(3);
    accepting = true;
    raw.emit('drain');
    await waitFor(async () => chunks.length === 4);
    expect(messages()[3]).toMatchObject({ type: 'location', status: 'PICKED_UP', rider_location: CENTRE });

    raw.emit('close');
    await waitFor(async () => (await subscribers(riderChannel(rider.id))) === 0, 3000);
  });
});

describe('hub', () => {
  it('counts references per channel and survives release racing subscribe', async () => {
    const got: string[] = [];
    const publish = () => publishOrderChanged({ id: 'hub-test', status: 'READY', riderId: null });
    const listen = (name: string) => subscribe('order:hub-test', () => void got.push(name));

    const [releaseA, releaseB] = await Promise.all([listen('a'), listen('b')]);
    await publish();
    await waitFor(async () => got.length === 2);

    await releaseA();
    await releaseA(); // a second call must not take b's reference
    await publish();
    await waitFor(async () => got.length === 3);
    expect(got.sort()).toEqual(['a', 'b', 'b']);

    const [, releaseC] = await Promise.all([releaseB(), listen('c')]);
    await publish();
    await waitFor(async () => got.includes('c'), 3000);
    await releaseC();
    expect(await subscribers('order:hub-test')).toBe(0);
  });

  it('a failing listener does not affect the others', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const releaseBad = await subscribe('order:hub-bad', () => {
      throw new Error('boom');
    });
    const good = vi.fn();
    const releaseGood = await subscribe('order:hub-bad', good);
    await publishOrderChanged({ id: 'hub-bad', status: 'READY', riderId: null });
    await waitFor(async () => good.mock.calls.length === 1);
    await Promise.all([releaseBad(), releaseGood()]);
    quiet.mockRestore();
  });
});

it('limits the open streams of one user and frees the place on disconnect', async () => {
  const customer = await seedUser('customer');
  const order = await seedOrder({ customerId: customer.id });
  const limit = config.TRACK_STREAMS_MAX;
  const clients = await Promise.all(Array.from({ length: limit }, () => track(order.id, customer)));
  expect(clients.every((c) => c.res.status === 200)).toBe(true);
  expect((await track(order.id, customer)).res.status).toBe(429);
  clients[0]!.close();
  await waitFor(async () => (await track(order.id, customer)).res.status === 200);
});
