import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { createHmac, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { config } from '../../config.ts';
import { haversineKm, offsetPoint, type Point } from '../../lib/geo.ts';

/** Far from the default test city, so demo riders never compete for anyone else's orders. */
export const DEMO_CENTRE: Point = { lat: 26.9124, lng: 75.7873 };

/** Beyond any search radius. */
const RIDER_HOME = offsetPoint(DEMO_CENTRE, 60, 270);

const PING_EVERY_MS = 2_000;
const OFFER_POLL_MS = 900;
const RIDER_CAPACITY = 2;
/** New orders arrive during this share of the run; the rest is for delivering them. */
const ARRIVAL_SHARE = 0.45;
/** Added to `seconds` before the run is cut off, whatever is still open. */
const GRACE_MS = 90_000;
/** Waiting 10 s counts as being 100 m closer, or a far pickup would lose to every new one nearby. */
const WAIT_CREDIT_KM_PER_MS = 0.00001;
const IGNORE_RATE = 0.05;
const DOUBLE_TAP_RATE = 0.2;

/** Marks demo orders, so that a run can find what an interrupted one left behind. */
const DROP_ADDRESS = 'Tomato Live demo city';

const KITCHENS = [
  'Pink City Thali', 'Masala Dosa Corner', 'Rajwada Chaat', 'Kachori & Lassi',
  'Biryani Junction', 'Kulfi Point', 'Momo Stall', 'Tandoor Lane',
];
const DISHES: Array<[name: string, price: number]> = [
  ['Dal baati churma', 220], ['Paneer tikka roll', 160], ['Masala dosa', 120], ['Pyaaz kachori', 60],
  ['Veg biryani', 210], ['Laal maas', 340], ['Mango lassi', 80], ['Chole bhature', 150],
];

export type CityOptions = { riders: number; orders: number; seconds: number };
export type Restaurant = Point & { id: string; name: string };
export type Stop = { order_id: string; to: 'pickup' | 'dropoff' };
export type Refusal = { order_id: string; rider_id: string; attempt: 'double_tap' | 'too_late'; code: string };
export type CityOrder = { id: string; restaurant_id: string; item: string; total: number; pickup: Point; dropoff: Point };

/** What the city tells its audience. Everything else is read from Redis and Postgres. */
export type CityObserver = {
  onActors(riders: Array<{ id: string; capacity: number }>, restaurants: Restaurant[]): Promise<void>;
  onOrder(order: CityOrder): void;
  onRefused(refusal: Refusal): void;
};

export type City = {
  /** Settles when every order is delivered, on stop, or at the hard limit. Rejects only if the city cannot start. */
  done: Promise<'finished' | 'stopped' | 'timed_out'>;
  /** Ends the run. With `tidy`, orders still waiting are cancelled so that dispatch forgets them. */
  stop(tidy: boolean): void;
  /**
   * Call after `done`. Riders count as online for a minute after their last ping, so
   * they drive out of town: otherwise the next run's offers would go to them.
   */
  sendRidersHome(): Promise<void>;
  nextStopOf(riderId: string): Stop | null;
  failures(): Record<string, number>;
};

type Actor = { id: string; token: string };
type Reply = { status: number; body: any };
type Rider = Actor & {
  capacity: number;
  pos: Point;
  kmh: number;
  stops: Array<Stop & { at: Point; since: number }>;
  heading: Stop | null;
  roamTo: Point | null;
  seen: Set<string>;
};
type OpenOrder = CityOrder & { restaurant: Actor };

const between = (a: number, b: number) => a + Math.random() * (b - a);
const pick = <T>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)]!;

/** Even spread: sunflower pattern, nudged so that it does not look like one. */
function kitchenSpots(count: number, radiusKm: number): Point[] {
  const turn = Math.random() * 360;
  return Array.from({ length: count }, (_, i) =>
    offsetPoint(DEMO_CENTRE, radiusKm * Math.sqrt((i + 0.5) / count) * between(0.92, 1.08), turn + i * 137.5),
  );
}

/**
 * A small city that uses the public HTTP API exactly like an outside client:
 * restaurants, customers, a payment provider and riders with a phone each.
 * It never touches the database.
 */
export function startCity(
  inject: (request: InjectOptions) => Promise<LightMyRequestResponse>,
  adminToken: string,
  options: CityOptions,
  observer: CityObserver,
): City {
  const abort = new AbortController();
  const { signal } = abort;
  const pause = (ms: number) => sleep(ms, undefined, { signal });
  const startedAt = Date.now();
  const arrivalMs = options.seconds * 1000 * ARRIVAL_SHARE;
  const hardStopAt = startedAt + options.seconds * 1000 + GRACE_MS;
  // Short runs get a smaller city, otherwise nobody would arrive in time.
  const radiusKm = Math.min(0.45, options.seconds * 0.015);
  const maxDropKm = Math.min(0.5, Math.max(0.15, options.seconds * 0.004));

  const failures = new Map<string, number>();
  const riders = new Map<string, Rider>();
  const open = new Map<string, OpenOrder>();
  let restaurants: Array<Restaurant & Actor> = [];
  let ignored = 0;
  let answered = 0;
  let tidyUp = false;
  let settled = 0; // delivered, or given up on

  async function call(
    method: 'GET' | 'POST',
    path: string,
    opts: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string>; expect?: number[] } = {},
  ): Promise<Reply> {
    const payload = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
    let reply: Reply;
    try {
      const res = await inject({
        method,
        url: `/api${path}`,
        headers: {
          ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
          ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
          ...opts.headers,
        },
        ...(payload === undefined ? {} : { payload }),
      });
      reply = { status: res.statusCode, body: res.json() };
    } catch (err) {
      reply = { status: 0, body: { error: { code: (err as Error).name } } };
    }
    if (!signal.aborted && reply.status >= 0 && (reply.status < 200 || reply.status > 299) && !opts.expect?.includes(reply.status)) {
      const key = `${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')} ${reply.status} ${reply.body?.error?.code ?? ''}`.trim();
      failures.set(key, (failures.get(key) ?? 0) + 1);
    }
    return reply;
  }

  /** For calls that are safe to repeat: a hiccup must not strand an order. */
  async function persist(send: () => Promise<Reply>): Promise<Reply> {
    for (let attempt = 1; ; attempt++) {
      const reply = await send();
      if ((reply.status > 0 && reply.status < 500 && reply.status !== 429) || attempt === 4) return reply;
      await pause(400 * attempt);
    }
  }

  const setStatus = async (orderId: string, token: string, status: string): Promise<boolean> => {
    const reply = await persist(() => call('POST', `/orders/${orderId}/status`, { token, body: { status } }));
    return reply.status === 200;
  };

  // ---------------------------------------------------------------- actors

  /** After a restart in mid-run, abandoned orders would still ask for riders and fill this run's slots. */
  async function cancelForgotten(): Promise<void> {
    for (;;) {
      const reply = await call('GET', '/orders?status=READY&limit=100', { token: adminToken });
      const forgotten = ((reply.body?.orders ?? []) as Array<{ id: string; dropoff: { address: string | null } }>)
        .filter((o) => o.dropoff.address === DROP_ADDRESS);
      const body = { status: 'CANCELLED', reason: 'The demo run was interrupted' };
      const replies = await Promise.all(
        forgotten.map((o) => call('POST', `/orders/${o.id}/status`, { token: adminToken, body, expect: [409] })),
      );
      if (!replies.some((r) => r.status === 200)) return;
    }
  }

  async function createActors(): Promise<Actor[]> {
    const kitchens = Math.min(KITCHENS.length, Math.max(2, Math.ceil(options.riders / 4)));
    const spots = kitchenSpots(kitchens, radiusKm);
    const customersEach = Math.ceil(Math.min(options.orders, 40) / kitchens);
    const replies = await Promise.all(
      spots.map((near, i) => {
        const share = Math.floor(options.riders / kitchens) + (i < options.riders % kitchens ? 1 : 0);
        const body = { riders: share, restaurants: 1, customers: customersEach, near, rider_capacity: RIDER_CAPACITY };
        return call('POST', '/eval/actors', { body });
      }),
    );
    const bad = replies.find((r) => r.status < 200 || r.status > 299);
    if (bad) throw new Error(`The demo actors could not be created (${bad.status} ${bad.body?.error?.code ?? ''})`);

    const customers: Actor[] = [];
    replies.forEach(({ body }, i) => {
      const near = spots[i]!;
      restaurants.push({ ...(body.restaurants[0] as Actor), ...near, name: KITCHENS[i]! });
      customers.push(...(body.customers as Actor[]));
      for (const r of body.riders as Array<Actor & { capacity: number }>) {
        const pos = offsetPoint(DEMO_CENTRE, radiusKm * Math.sqrt(Math.random()) * 1.1, Math.random() * 360);
        riders.set(r.id, { ...r, pos, kmh: between(45, 60), stops: [], heading: null, roamTo: null, seen: new Set() });
      }
    });
    return customers;
  }

  // ---------------------------------------------------------------- riders

  const ping = (r: Rider) => call('POST', `/riders/${r.id}/location`, { token: r.token, body: r.pos });

  /** One phone: drives to the nearest stop, or wanders between kitchens, and pings on the way. */
  async function drive(r: Rider): Promise<void> {
    await pause(Math.random() * PING_EVERY_MS);
    for (;;) {
      const cost = (s: (typeof r.stops)[number]) => haversineKm(r.pos, s.at) - (Date.now() - s.since) * WAIT_CREDIT_KM_PER_MS;
      const stop = r.stops.toSorted((a, b) => cost(a) - cost(b))[0] ?? null;
      r.heading = stop && { order_id: stop.order_id, to: stop.to };
      if (stop) r.roamTo = null;
      else r.roamTo ??= offsetPoint(pick(restaurants), between(0.05, 0.3), Math.random() * 360);
      const target = stop?.at ?? r.roamTo!;

      const km = haversineKm(r.pos, target);
      const stepKm = (r.kmh * PING_EVERY_MS) / 3_600_000;
      if (km > stepKm) {
        await pause(PING_EVERY_MS);
        const f = stepKm / km;
        r.pos = { lat: r.pos.lat + (target.lat - r.pos.lat) * f, lng: r.pos.lng + (target.lng - r.pos.lng) * f };
        await ping(r);
        continue;
      }
      await pause(Math.max(150, (km / r.kmh) * 3_600_000));
      r.pos = target;
      r.roamTo = null;
      await ping(r);
      if (stop) await arrive(r, stop);
    }
  }

  async function arrive(r: Rider, stop: Rider['stops'][number]): Promise<void> {
    r.stops = r.stops.filter((s) => s !== stop);
    const order = open.get(stop.order_id)!;
    if (stop.to === 'pickup') {
      if (await setStatus(order.id, r.token, 'PICKED_UP')) r.stops.push({ order_id: order.id, to: 'dropoff', at: order.dropoff, since: Date.now() });
      else settled++;
      return;
    }
    if (await setStatus(order.id, r.token, 'DELIVERED')) open.delete(order.id);
    settled++;
  }

  async function pollOffers(r: Rider): Promise<void> {
    await pause(Math.random() * OFFER_POLL_MS);
    for (;;) {
      const reply = await call('GET', `/riders/${r.id}/offers`, { token: r.token });
      for (const offer of (reply.body?.offers ?? []) as Array<{ offer_id: string; order_id: string; expires_at: string }>) {
        if (r.seen.has(offer.offer_id)) continue;
        r.seen.add(offer.offer_id);
        const order = open.get(offer.order_id);
        if (!order) continue;
        if (shouldIgnore()) background(answerTooLate(r, offer));
        else await accept(r, offer.offer_id, order);
      }
      await pause(OFFER_POLL_MS * between(0.85, 1.15));
    }
  }

  /** About 5% of offers, at least one per run, and only while the next rider still has time to deliver. */
  function shouldIgnore(): boolean {
    answered++;
    if (Date.now() + config.OFFER_TTL_MS > startedAt + options.seconds * 1000) return false;
    if (Math.random() >= IGNORE_RATE && !(ignored === 0 && answered >= 4)) return false;
    ignored++;
    return true;
  }

  /** Some riders tap twice. Only one of the two requests may win. */
  async function accept(r: Rider, offerId: string, order: OpenOrder): Promise<void> {
    const tap = () => call('POST', `/riders/${r.id}/offers/${offerId}/accept`, { token: r.token, expect: [409] });
    const replies = await Promise.all(Math.random() < DOUBLE_TAP_RATE ? [tap(), tap()] : [tap()]);
    if (replies.some((x) => x.status === 200)) {
      r.stops.push({ order_id: order.id, to: 'pickup', at: order.pickup, since: Date.now() });
      if (replies.length > 1) replies.forEach((x) => reportRefusal(x, r, order.id, 'double_tap'));
      return;
    }
    // A lost reply (status 0 or 5xx) leaves the offer open: look at it again on the next poll.
    if (replies.every((x) => x.status !== 409)) r.seen.delete(offerId);
  }

  async function answerTooLate(r: Rider, offer: { offer_id: string; order_id: string; expires_at: string }): Promise<void> {
    await pause(Math.max(0, Date.parse(offer.expires_at) - Date.now()) + between(300, 1200));
    const reply = await call('POST', `/riders/${r.id}/offers/${offer.offer_id}/accept`, { token: r.token, expect: [409] });
    reportRefusal(reply, r, offer.order_id, 'too_late');
  }

  function reportRefusal(reply: Reply, r: Rider, orderId: string, attempt: Refusal['attempt']): void {
    if (reply.status === 409) observer.onRefused({ order_id: orderId, rider_id: r.id, attempt, code: reply.body.error.code });
  }

  // ---------------------------------------------------------------- orders

  async function placeOrder(customer: Actor): Promise<void> {
    const restaurant = pick(restaurants);
    const dropoff = offsetPoint(restaurant, between(maxDropKm * 0.4, maxDropKm), Math.random() * 360);
    const [name, price] = pick(DISHES);
    const quantity = 1 + Math.floor(Math.random() * 3);
    const key = randomUUID();
    const created = await persist(() =>
      call('POST', '/orders', {
        token: customer.token,
        headers: { 'idempotency-key': key },
        body: { restaurant_id: restaurant.id, items: [{ name, quantity, price }], dropoff: { ...dropoff, address: DROP_ADDRESS } },
      }),
    );
    if (created.status !== 200 && created.status !== 201) return void settled++;
    const { id, total, pickup } = created.body as { id: string; total: number; pickup: Point };
    const order: CityOrder = { id, restaurant_id: restaurant.id, item: `${quantity} x ${name}`, total, pickup, dropoff };
    open.set(id, { ...order, restaurant });
    observer.onOrder(order); // without the restaurant: its token must not reach the public stream

    await pause(between(200, 800));
    const raw = JSON.stringify({ id: `evt_demo_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: id, amount: total } });
    const paid = await persist(() => call('POST', '/payments/webhook', { raw, headers: { 'x-signature': sign(raw) } }));
    if (paid.status !== 200) return void settled++;

    await pause(between(1000, 3500)); // the kitchen
    if (!(await setStatus(id, restaurant.token, 'READY'))) settled++;
  }

  function sign(raw: string): string {
    const t = Math.floor(Date.now() / 1000);
    return `t=${t},v1=${createHmac('sha256', config.PAYMENT_WEBHOOK_SECRET).update(`${t}.${raw}`).digest('hex')}`;
  }

  // ---------------------------------------------------------------- run

  const tasks = new Set<Promise<void>>();
  /** Runs until it ends or the city stops. A failure ends this task only, never the process. */
  function background(task: Promise<void>): void {
    const guarded = task
      .catch((err: Error) => {
        if (!signal.aborted) failures.set(`internal: ${err.message}`, (failures.get(`internal: ${err.message}`) ?? 0) + 1);
      })
      .finally(() => tasks.delete(guarded));
    tasks.add(guarded);
  }

  async function live(): Promise<'finished' | 'timed_out'> {
    await cancelForgotten();
    const customers = await createActors();
    await observer.onActors([...riders.values()].map(({ id, capacity }) => ({ id, capacity })), restaurants.map(({ token: _, ...r }) => r));
    // Riders are offline until their first ping.
    await Promise.all([...riders.values()].map(ping));
    for (const r of riders.values()) {
      background(drive(r));
      background(pollOffers(r));
    }

    const firstAt = Date.now();
    for (let i = 0; i < options.orders; i++) {
      const wait = firstAt + (i * arrivalMs) / options.orders - Date.now();
      if (wait > 0) await pause(wait);
      background(placeOrder(customers[i % customers.length]!));
    }
    while (settled < options.orders) {
      if (Date.now() > hardStopAt) return 'timed_out';
      await pause(250);
    }
    return 'finished';
  }

  /** An order nobody will ever collect would stay in the dispatch queue and count as surge. */
  async function cancelLeftovers(): Promise<void> {
    await Promise.all(
      [...open.values()].map((o) =>
        call('POST', `/orders/${o.id}/status`, {
          token: o.restaurant.token,
          body: { status: 'CANCELLED', reason: 'The demo run ended' },
          expect: [409],
        }),
      ),
    );
  }

  const done = (async () => {
    let outcome: 'finished' | 'stopped' | 'timed_out';
    try {
      outcome = await live();
      tidyUp = true;
    } catch (err) {
      if (!signal.aborted) throw err;
      outcome = 'stopped';
    } finally {
      abort.abort();
      await Promise.all(tasks);
    }
    if (tidyUp) await cancelLeftovers();
    return outcome;
  })();

  return {
    done,
    stop(tidy) {
      tidyUp = tidy;
      abort.abort();
    },
    async sendRidersHome() {
      if (!tidyUp) return;
      await Promise.all([...riders.values()].map((r) => ping({ ...r, pos: RIDER_HOME })));
    },
    nextStopOf: (id) => riders.get(id)?.heading ?? null,
    failures: () => Object.fromEntries(failures),
  };
}
