import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { createHmac, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { config } from '../../config.ts';
import { haversineKm, offsetPoint, type Point } from '../../lib/geo.ts';
import { ahmedabadStreets } from './streets.ts';

/**
 * Law Garden, Ahmedabad, in the middle of the map in public/ahmedabad.json. Far from
 * the default test city, so demo riders never compete for anyone else's orders.
 */
export const DEMO_CENTRE: Point = { lat: 23.0262, lng: 72.5609 };

/** Beyond any search radius. */
const RIDER_HOME = offsetPoint(DEMO_CENTRE, 60, 270);

const PING_EVERY_MS = 2_000;
const OFFER_POLL_MS = 900;
const RIDER_CAPACITY = 2;
/** New orders arrive during this share of the run; the rest is for delivering them. */
const ARRIVAL_SHARE = 0.45;
/** Added to `seconds` before the run is cut off, whatever is still open. */
const GRACE_MS = 90_000;
/** Waiting 10 s counts as being 60 m closer, or a far pickup would lose to every new one nearby. */
const WAIT_CREDIT_KM_PER_MS = 0.000006;
const IGNORE_RATE = 0.05;
const DOUBLE_TAP_RATE = 0.2;

/** Marks demo orders, so that a run can find what an interrupted one left behind. */
const DROP_ADDRESS = 'Tomato Live demo city';

const KITCHENS = [
  'Dhokla Corner', 'Dabeli Junction', 'Fafda House', 'Thali Ghar',
  'Khichu Stall', 'Kulfi Point', 'Dosa Counter', 'Tandoor Lane',
];
const DISHES: Array<[name: string, price: number]> = [
  ['Gujarati thali', 260], ['Khaman dhokla', 80], ['Fafda jalebi', 90], ['Kutchi dabeli', 40],
  ['Undhiyu puri', 220], ['Masala dosa', 120], ['Paneer tikka roll', 160], ['Mango chaas', 50],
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
  /** The turns between a rider's last ping and that stop, which comes last. */
  wayOf(riderId: string): Point[];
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
  /** The corners still ahead on the way to `target`, after `ahead`, where the next ping will be. */
  way: Point[];
  ahead: Point;
  target: Point | null;
  seen: Set<string>;
};
type OpenOrder = CityOrder & { restaurant: Actor };

const between = (a: number, b: number) => a + Math.random() * (b - a);
const pick = <T>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)]!;

/** A door on the nearest street, a few metres off the road. */
const doorNear = (p: Point): Point => offsetPoint(ahmedabadStreets().snap(p), 0.014, Math.random() * 360);

/** Even spread: sunflower pattern, nudged so that it does not look like one. */
function kitchenSpots(count: number, radiusKm: number): Point[] {
  const turn = Math.random() * 360;
  return Array.from({ length: count }, (_, i) =>
    doorNear(offsetPoint(DEMO_CENTRE, radiusKm * Math.sqrt((i + 0.5) / count) * between(0.92, 1.08), turn + i * 137.5)),
  );
}

/** Along the streets to the door. */
function planWay(from: Point, door: Point): Point[] {
  const way = ahmedabadStreets().route(from, door);
  // Between two corners already: do not turn back to the one behind.
  if (way.length > 1 && haversineKm(from, way[1]!) <= haversineKm(way[0]!, way[1]!)) way.shift();
  return [...way, door];
}

/** Leaves out the corners where the street goes straight on. */
const turnsOf = (way: Point[]): Point[] =>
  way.filter((p, i) => {
    const [before, after] = [way[i - 1], way[i + 1]];
    return !before || !after || haversineKm(before, p) + haversineKm(p, after) - haversineKm(before, after) > 0.0004;
  });

const drivingKm = (from: Point, door: Point): number =>
  planWay(from, door).reduce(({ km, at }, p) => ({ km: km + haversineKm(at, p), at: p }), { km: 0, at: from }).km;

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
  // Short runs get a smaller city, otherwise nobody would arrive in time. Straight-line
  // distances: the way along the streets is about 1.35 times as long.
  const radiusKm = Math.min(0.3, options.seconds * 0.011);
  const maxDropKm = Math.min(0.28, Math.max(0.12, options.seconds * 0.003));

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
        const pos = ahmedabadStreets().snap(offsetPoint(DEMO_CENTRE, radiusKm * Math.sqrt(Math.random()) * 1.1, Math.random() * 360));
        riders.set(r.id, { ...r, pos, kmh: between(55, 70), stops: [], heading: null, roamTo: null, way: [], ahead: pos, target: null, seen: new Set() });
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
      const cost = (s: (typeof r.stops)[number]) => drivingKm(r.pos, s.at) - (Date.now() - s.since) * WAIT_CREDIT_KM_PER_MS;
      // Once on the way to a stop, finish it: streets wind, so another one can seem nearer for a moment.
      const stop = r.stops.find((s) => s.at === r.target) ?? r.stops.toSorted((a, b) => cost(a) - cost(b))[0] ?? null;
      r.heading = stop && { order_id: stop.order_id, to: stop.to };
      if (stop) r.roamTo = null;
      else r.roamTo ??= ahmedabadStreets().snap(offsetPoint(pick(restaurants), between(0.05, 0.3), Math.random() * 360));
      const target = stop?.at ?? r.roamTo!;
      if (r.target !== target) {
        r.target = target;
        r.way = planWay(r.pos, target);
      }

      const stepKm = (r.kmh * PING_EVERY_MS) / 3_600_000;
      let leftKm = stepKm;
      let pos = r.pos;
      while (r.way.length > 0 && leftKm > 0) {
        const corner = r.way[0]!;
        const km = haversineKm(pos, corner);
        const f = Math.min(1, leftKm / Math.max(km, 1e-9));
        pos = f === 1 ? corner : { lat: pos.lat + (corner.lat - pos.lat) * f, lng: pos.lng + (corner.lng - pos.lng) * f };
        if (f === 1) r.way.shift();
        leftKm -= km;
      }
      r.ahead = pos;
      const arrived = r.way.length === 0;
      await pause(arrived ? Math.max(150, ((stepKm - Math.max(0, leftKm)) / r.kmh) * 3_600_000) : PING_EVERY_MS);
      r.pos = pos;
      await ping(r);
      if (!arrived) continue;
      r.target = r.roamTo = null;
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

  /** A home that is as close by street as it looks on the map. */
  function homeNear(restaurant: Point): Point {
    const tries = Array.from({ length: 6 }, () => {
      const door = doorNear(offsetPoint(restaurant, between(maxDropKm * 0.4, maxDropKm), Math.random() * 360));
      return { door, detour: drivingKm(restaurant, door) / Math.max(0.05, haversineKm(restaurant, door)) };
    });
    return (tries.find((t) => t.detour < 1.5) ?? tries.toSorted((a, b) => a.detour - b.detour)[0]!).door;
  }

  async function placeOrder(customer: Actor): Promise<void> {
    const restaurant = pick(restaurants);
    const dropoff = homeNear(restaurant);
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
    wayOf(id) {
      const r = riders.get(id);
      return r?.heading ? turnsOf([r.ahead, ...r.way]) : [];
    },
    failures: () => Object.fromEntries(failures),
  };
}
