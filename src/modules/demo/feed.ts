import { and, asc, eq, gt, sql } from 'drizzle-orm';
import type { ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyBaseLogger } from 'fastify';
import { db } from '../../db/client.ts';
import { offers, orderEvents, type OrderStatus } from '../../db/schema.ts';
import { AppError } from '../../lib/errors.ts';
import { riderChannel } from '../../lib/events.ts';
import { haversineKm, type Point } from '../../lib/geo.ts';
import { subscribe } from '../tracking/hub.ts';
import type { City, CityOptions, CityOrder, Refusal, Restaurant, Stop } from './city.ts';

const FLUSH_EVERY_MS = 500;
const CHECK_EVERY_MS = 1_000;
const HEARTBEAT_EVERY_MS = 15_000;
/** Ids are handed out before commit, so an older id can become visible after a newer one. */
const LATE_COMMIT_MS = 5_000;
/** A client this far behind is not reading. It reconnects and gets a snapshot. */
const MAX_BUFFERED_BYTES = 4_000_000;
const MAX_CLIENTS = 200;
/** So that one viewer cannot take every place. */
const MAX_CLIENTS_PER_ADDRESS = 10;

export type RunState = 'running' | 'stopping' | 'finished' | 'stopped' | 'timed_out' | 'failed';
type Run = CityOptions & { id: string; state: RunState; started_at: string; ended_at: string | null; error: string | null };

/** A rider who was closer than the one chosen, and why they did not get the offer. */
type Passed = { rider_id: string; distance_km: number; why: 'full' | 'asked' };
type OfferView = {
  offer_id: string;
  rider_id: string;
  outcome: 'pending' | 'accepted' | 'rejected' | 'expired' | 'cancelled';
  distance_km: number;
  surge: number | null;
  batched_with: string | null;
  round: number;
  sent_at: string;
  passed: Passed[];
};
type OrderView = CityOrder & { status: OrderStatus; rider_id: string | null; offers: OfferView[] };
type RiderView = { id: string; capacity: number; lat: number | null; lng: number | null; next: Stop | null; way: Array<[lat: number, lng: number]> };

type ItemKind =
  | 'placed' | 'paid' | 'ready' | 'picked_up' | 'delivered' | 'cancelled'
  | 'offer_sent' | 'offer_accepted' | 'offer_rejected' | 'offer_expired' | 'no_rider' | 'refused';
type Item = { seq: number; at: string; kind: ItemKind; order_id: string; rider_id?: string } & Record<string, unknown>;

type Percentiles = { p50: number | null; p95: number | null };
type Stats = {
  checked_at: string;
  checks: number;
  orders: number;
  by_status: Partial<Record<OrderStatus, number>>;
  assigned: number;
  /** Computed by Postgres from this run's rows, not from what the page was told. */
  double_assigned: number;
  over_capacity: number;
  highest_load: number;
  ready_to_offer_ms: Percentiles;
  ready_to_assigned_ms: Percentiles;
  refused: { double_tap: number; too_late: number };
  expired: number;
  failed_requests: Record<string, number>;
};

type RunData = {
  run: Run;
  city: City | null;
  restaurants: Restaurant[];
  riders: Map<string, RiderView>;
  /** Last pings per rider, to know where everybody was when an offer went out. */
  trail: Map<string, Array<Point & { at: number }>>;
  /** Orders in hand plus open offers, replayed from the event log. */
  load: Map<string, Set<string>>;
  moved: Set<string>;
  orders: Map<string, OrderView>;
  items: Item[];
  unsent: { items: Item[]; orders: Set<string> };
  seen: Set<number>;
  marks: Array<{ at: number; id: number }>;
  refused: { double_tap: number; too_late: number };
  stats: Stats | null;
  releases: Array<() => Promise<void>>;
};

const STATUS_ITEM: Partial<Record<OrderStatus, ItemKind>> = {
  PLACED: 'placed', READY: 'ready', PICKED_UP: 'picked_up', DELIVERED: 'delivered', CANCELLED: 'cancelled',
};
const OFFER_END = {
  OFFER_ACCEPTED: ['offer_accepted', 'accepted'],
  OFFER_REJECTED: ['offer_rejected', 'rejected'],
  OFFER_EXPIRED: ['offer_expired', 'expired'],
} as const;

/**
 * Follows one demo run and shows it to any number of viewers. One producer: the
 * cost does not depend on how many people watch. Positions come from the same
 * Redis channels that customers' tracking uses, everything else from Postgres.
 */
export function createFeed(log: FastifyBaseLogger) {
  const clients = new Map<ServerResponse, string>(); // stream -> client address
  let data: RunData | null = null;
  let heartbeat: NodeJS.Timeout | undefined;

  // ---------------------------------------------------------------- viewers

  function write(client: ServerResponse, chunk: string): void {
    if (client.writableLength > MAX_BUFFERED_BYTES) client.destroy();
    else client.write(chunk);
  }

  function broadcast(message: object): void {
    if (clients.size === 0) return;
    const chunk = `data: ${JSON.stringify(message)}\n\n`;
    for (const client of clients.keys()) write(client, chunk);
  }

  function snapshot(): object {
    if (!data) return { type: 'snapshot', run: null, restaurants: [], riders: [], orders: [], items: [], stats: null };
    return {
      type: 'snapshot',
      run: data.run,
      restaurants: data.restaurants,
      riders: [...data.riders.values()],
      orders: [...data.orders.values()],
      items: data.items,
      stats: data.stats,
    };
  }

  /** Call in the same tick as addClient. */
  function assertRoomFor(address: string): void {
    let own = 0;
    for (const a of clients.values()) if (a === address) own++;
    if (own >= MAX_CLIENTS_PER_ADDRESS) {
      throw new AppError(429, 'TOO_MANY_STREAMS', 'Too many open streams from your address, close one first', { limit: MAX_CLIENTS_PER_ADDRESS });
    }
    if (clients.size >= MAX_CLIENTS) throw new AppError(503, 'TOO_MANY_VIEWERS', 'Too many people are watching, try again later');
  }

  /** `raw` must be hijacked, with the SSE headers already sent. */
  function addClient(raw: ServerResponse, address: string): void {
    const leave = () => {
      clients.delete(raw);
      if (clients.size === 0) clearInterval(heartbeat);
    };
    raw.on('close', leave);
    raw.on('error', leave);
    if (raw.destroyed) return;
    if (clients.size === 0) {
      heartbeat = setInterval(() => clients.forEach((_, c) => write(c, ': keep-alive\n\n')), HEARTBEAT_EVERY_MS);
    }
    // The snapshot has every item, so none of them may be broadcast again afterwards.
    // All in one tick: nothing can come in between.
    if (data) flushEvents(data);
    raw.write(`retry: 2000\ndata: ${JSON.stringify(snapshot())}\n\n`);
    clients.set(raw, address);
  }

  // ---------------------------------------------------------------- run

  function open(run: Run): void {
    data = {
      run, city: null, restaurants: [], riders: new Map(), trail: new Map(), load: new Map(), moved: new Set(),
      orders: new Map(), items: [], unsent: { items: [], orders: new Set() }, seen: new Set(), marks: [{ at: 0, id: 0 }],
      refused: { double_tap: 0, too_late: 0 }, stats: null, releases: [],
    };
    broadcast(snapshot());
  }

  /** Runs until `signal` aborts. Each loop waits for its own work, so a slow query never piles up. */
  async function follow(city: City, signal: AbortSignal): Promise<void> {
    const d = data!;
    d.city = city;
    const every = async (ms: number, what: string, work: () => Promise<void>) => {
      while (!signal.aborted) {
        await work().catch((err: Error) => log.warn({ err }, `demo: ${what} failed`));
        await sleep(ms, undefined, { signal }).catch(() => {});
      }
    };
    await Promise.all([
      every(FLUSH_EVERY_MS, 'reading events', async () => {
        flushRiders(d);
        await readEvents(d);
      }),
      every(CHECK_EVERY_MS, 'checking guarantees', () => check(d)),
    ]);
  }

  /** Reads what is left, checks the guarantees one last time and announces the end. */
  async function close(state: RunState, error: string | null = null): Promise<void> {
    const d = data!;
    await Promise.all(d.releases.map((release) => release()));
    try {
      for (const r of d.riders.values()) Object.assign(r, { next: null, way: [] });
      flushRiders(d, true);
      await readEvents(d);
      await check(d);
    } catch (err) {
      log.warn({ err }, 'demo: final check failed');
    }
    setState(state, error);
  }

  function setState(state: RunState, error: string | null = null): void {
    const d = data!;
    const over = state !== 'running' && state !== 'stopping';
    d.run = { ...d.run, state, error, ended_at: over ? new Date().toISOString() : null };
    broadcast({ type: 'run', run: d.run });
  }

  // ---------------------------------------------------------------- sources

  async function onActors(riders: Array<{ id: string; capacity: number }>, restaurants: Restaurant[]): Promise<void> {
    const d = data!;
    d.restaurants = restaurants;
    for (const r of riders) {
      d.riders.set(r.id, { ...r, lat: null, lng: null, next: null, way: [] });
      d.trail.set(r.id, []);
      d.load.set(r.id, new Set());
    }
    d.releases = await Promise.all(
      riders.map(({ id }) =>
        subscribe(riderChannel(id), (m) => {
          if (m.kind !== 'rider') return;
          const trail = d.trail.get(id)!;
          trail.push({ lat: m.lat, lng: m.lng, at: Date.parse(m.at) });
          if (trail.length > 6) trail.shift();
          Object.assign(d.riders.get(id)!, { lat: m.lat, lng: m.lng });
          d.moved.add(id);
        }),
      ),
    );
    broadcast(snapshot());
  }

  function onOrder(order: CityOrder): void {
    data!.orders.set(order.id, { ...order, status: 'PLACED', rider_id: null, offers: [] });
  }

  function onRefused({ attempt, ...refusal }: Refusal): void {
    data!.refused[attempt]++;
    addItem(data!, { at: new Date().toISOString(), kind: 'refused', attempt, ...refusal });
  }

  function flushRiders(d: RunData, all = false): void {
    for (const r of d.riders.values()) {
      const next = all ? null : (d.city?.nextStopOf(r.id) ?? null);
      if (next?.order_id === r.next?.order_id && next?.to === r.next?.to) continue;
      r.next = next;
      d.moved.add(r.id);
    }
    const ids = all ? [...d.riders.keys()] : [...d.moved];
    d.moved.clear();
    const riders = ids.map((id) => d.riders.get(id)!).filter((r) => r.lat !== null);
    for (const r of riders) r.way = (r.next && d.city?.wayOf(r.id).map((p) => [Number(p.lat.toFixed(5)), Number(p.lng.toFixed(5))])) || [];
    if (riders.length > 0) broadcast({ type: 'riders', riders });
  }

  function addItem(d: RunData, item: Omit<Item, 'seq'> & { kind: ItemKind; at: string; order_id: string }): void {
    const full = { seq: d.items.length + 1, ...item } as Item;
    d.items.push(full);
    d.unsent.items.push(full);
    d.unsent.orders.add(item.order_id);
  }

  async function readEvents(d: RunData): Promise<void> {
    if (d.orders.size > 0) {
      const now = Date.now();
      while (d.marks.length > 1 && now - d.marks[1]!.at > LATE_COMMIT_MS) d.marks.shift();
      const rows = await db
        .select({ event: orderEvents, reason: offers.reason })
        .from(orderEvents)
        .leftJoin(offers, and(eq(orderEvents.type, 'OFFER_SENT'), sql`${offers.id} = (${orderEvents.data}->>'offer_id')::uuid`))
        .where(and(sql`${orderEvents.orderId} = ANY(${sql.param([...d.orders.keys()])}::uuid[])`, gt(orderEvents.id, d.marks[0]!.id)))
        .orderBy(asc(orderEvents.id));
      const last = rows.at(-1)?.event.id;
      if (last) d.marks.push({ at: now, id: Math.max(last, d.marks.at(-1)!.id) });
      for (const { event, reason } of rows) {
        if (d.seen.has(event.id)) continue;
        d.seen.add(event.id);
        apply(d, event, reason ?? {});
      }
    }
    flushEvents(d);
  }

  function flushEvents(d: RunData): void {
    if (d.unsent.orders.size === 0) return;
    const { items, orders } = d.unsent;
    d.unsent = { items: [], orders: new Set() };
    broadcast({ type: 'events', items, orders: [...orders].map((id) => d.orders.get(id)) });
  }

  function apply(d: RunData, event: typeof orderEvents.$inferSelect, reason: Record<string, unknown>): void {
    const order = d.orders.get(event.orderId)!;
    const base = { at: event.at.toISOString(), order_id: order.id };
    const { offer_id, rider_id } = event.data as { offer_id?: string; rider_id?: string };
    d.unsent.orders.add(order.id);

    switch (event.type) {
      case 'STATUS_CHANGED': {
        order.status = event.toStatus!;
        const kind = STATUS_ITEM[order.status];
        if (kind) addItem(d, { ...base, kind, ...(order.rider_id ? { rider_id: order.rider_id } : {}) });
        if (order.status !== 'DELIVERED' && order.status !== 'CANCELLED') return;
        for (const held of d.load.values()) held.delete(order.id);
        for (const o of order.offers) if (o.outcome === 'pending') o.outcome = 'cancelled';
        return;
      }
      case 'PAYMENT_SUCCEEDED':
        return addItem(d, { ...base, kind: 'paid', total: order.total });
      case 'NO_RIDER_FOUND':
        return addItem(d, { ...base, kind: 'no_rider', radius_km: event.data.radius_km, riders_in_range: event.data.riders_in_range });
      case 'OFFER_SENT': {
        const offer: OfferView = {
          offer_id: offer_id!,
          rider_id: rider_id!,
          outcome: 'pending',
          distance_km: Number(event.data.distance_km),
          surge: typeof reason.surge === 'number' ? reason.surge : null,
          batched_with: (event.data.batched_with as string | null | undefined) ?? null,
          round: Number(event.data.round ?? 0),
          sent_at: base.at,
          passed: [],
        };
        offer.passed = passedOver(d, order, offer, event.at.getTime());
        order.offers.push(offer);
        d.load.get(offer.rider_id)?.add(order.id);
        const { distance_km, surge, batched_with } = offer;
        return addItem(d, { ...base, kind: 'offer_sent', rider_id: offer.rider_id, offer_id, distance_km, surge, batched_with });
      }
      case 'OFFER_ACCEPTED':
      case 'OFFER_REJECTED':
      case 'OFFER_EXPIRED': {
        const [kind, outcome] = OFFER_END[event.type];
        const offer = order.offers.find((o) => o.offer_id === offer_id);
        if (offer) offer.outcome = outcome;
        if (outcome === 'accepted') order.rider_id = rider_id!;
        else d.load.get(rider_id!)?.delete(order.id);
        return addItem(d, { ...base, kind, rider_id, offer_id });
      }
    }
  }

  /** Everyone who was nearer when the offer went out, if the event log shows why they were passed over. */
  function passedOver(d: RunData, order: OrderView, offer: OfferView, at: number): Passed[] {
    const asked = new Set(order.offers.filter((o) => o.round === offer.round).map((o) => o.rider_id));
    const passed: Passed[] = [];
    for (const [id, trail] of d.trail) {
      const then = trail.findLast((p) => p.at <= at);
      if (id === offer.rider_id || !then) continue;
      const distance_km = haversineKm(then, order.pickup);
      if (distance_km >= offer.distance_km) continue;
      if (asked.has(id)) passed.push({ rider_id: id, distance_km, why: 'asked' });
      else if (d.load.get(id)!.size >= d.riders.get(id)!.capacity) passed.push({ rider_id: id, distance_km, why: 'full' });
    }
    return passed.sort((a, b) => a.distance_km - b.distance_km).slice(0, 5);
  }

  async function check(d: RunData): Promise<void> {
    const orderIds = sql`ANY(${sql.param([...d.orders.keys()])}::uuid[])`;
    const riderIds = sql`ANY(${sql.param([...d.riders.keys()])}::uuid[])`;
    // Loads are counted from the rows themselves, not read from the counters the CHECK protects.
    const { rows } = await db.execute<{
      double_assigned: number; over_capacity: number; highest_load: number; assigned: number; orders: number; expired: number;
      by_status: Stats['by_status'] | null; to_offer: number[] | null; to_assigned: number[] | null;
    }>(sql`
      WITH o AS (SELECT * FROM orders WHERE id = ${orderIds}),
      f AS (SELECT * FROM offers WHERE order_id = ${orderIds}),
      loads AS (
        SELECT r.capacity,
          (SELECT count(*) FROM orders x WHERE x.rider_id = r.id AND x.status IN ('READY', 'PICKED_UP'))
          + (SELECT count(*) FROM offers x WHERE x.rider_id = r.id AND x.status = 'PENDING') AS held
        FROM riders r WHERE r.id = ${riderIds}
      ),
      first_offer AS (
        SELECT greatest(0, extract(epoch FROM min(f.created_at) - o.ready_at) * 1000) AS ms
        FROM f JOIN o ON o.id = f.order_id GROUP BY o.id, o.ready_at
      )
      SELECT
        (SELECT count(*) FROM (SELECT 1 FROM f WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1) x)::int AS double_assigned,
        (SELECT count(*) FROM loads WHERE held > capacity)::int AS over_capacity,
        (SELECT coalesce(max(held), 0) FROM loads)::int AS highest_load,
        (SELECT count(*) FROM o)::int AS orders,
        (SELECT count(*) FROM o WHERE rider_id IS NOT NULL)::int AS assigned,
        (SELECT count(*) FROM f WHERE status = 'EXPIRED')::int AS expired,
        (SELECT jsonb_object_agg(status, n) FROM (SELECT status, count(*)::int AS n FROM o GROUP BY status) x) AS by_status,
        (SELECT percentile_cont(ARRAY[0.5, 0.95]) WITHIN GROUP (ORDER BY ms) FROM first_offer) AS to_offer,
        (SELECT percentile_cont(ARRAY[0.5, 0.95]) WITHIN GROUP (ORDER BY (extract(epoch FROM assigned_at - ready_at) * 1000)::float8)
          FROM o WHERE assigned_at IS NOT NULL) AS to_assigned
    `);
    const row = rows[0]!;
    const percentiles = (v: number[] | null): Percentiles => ({
      p50: v?.[0] == null ? null : Math.round(v[0]),
      p95: v?.[1] == null ? null : Math.round(v[1]),
    });
    d.stats = {
      checked_at: new Date().toISOString(),
      checks: (d.stats?.checks ?? 0) + 1,
      orders: row.orders,
      by_status: row.by_status ?? {},
      assigned: row.assigned,
      double_assigned: row.double_assigned,
      over_capacity: row.over_capacity,
      highest_load: row.highest_load,
      ready_to_offer_ms: percentiles(row.to_offer),
      ready_to_assigned_ms: percentiles(row.to_assigned),
      refused: d.refused,
      expired: row.expired,
      failed_requests: d.city?.failures() ?? {},
    };
    broadcast({ type: 'stats', stats: d.stats });
  }

  return {
    run: () => data?.run ?? null,
    assertRoomFor,
    addClient,
    open,
    follow,
    close,
    setState,
    observer: { onActors, onOrder, onRefused },
    /** Ends every stream, for shutdown. */
    disconnect(): void {
      clearInterval(heartbeat);
      for (const client of clients.keys()) client.end();
      clients.clear();
    },
  };
}
