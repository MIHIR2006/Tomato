// Load simulator and outside-in checker. Talks to the API over HTTP only, so it
// can be pointed at any deployment that has EVAL_HOOKS_ENABLED=true.
import { createHmac, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

const HELP = `Usage: npm run simulate -- [flags]

  --base <url>          API to drive            (default http://localhost:3000)
  --riders <n>          riders, 1-1000          (default 100)
  --orders <n>          orders to place         (default 200)
  --seconds <n>         spread orders over this (default 60)
  --capacity <n>        rider capacity, 1-10    (default 2)
  --secret <s>          webhook secret          (default $PAYMENT_WEBHOOK_SECRET or whsec_aiopen_r2_test)
  --ignore-rate <0..1>  share of offers a rider never answers (default 0)
  --ride <min,max>      seconds from accept to delivery       (default 2,6)

Exits 0 on PASS, 1 on FAIL. Stops after --seconds plus 60 s at the latest.`;

type Point = { lat: number; lng: number };
type Actor = { id: string; token: string };
type Order = { id: string; status: string; total: number; rider_id: string | null; pickup: Point; dropoff: Point };
type Reply = { status: number; body: any; code: string };
type Tracked = {
  id: string;
  customer: Actor;
  restaurant: Actor;
  pickup: Point;
  dropoff: Point;
  readyAt?: number;
  offeredAt?: number;
  assignedAt?: number;
  delivered: boolean;
  accepted: string[];
};
type Rider = Actor & {
  capacity: number;
  pos: Point;
  leg: { from: Point; to: Point; start: number; ms: number } | null;
  held: Set<string>;
  seen: Set<string>;
};

const { values: flags } = parseArgs({
  options: {
    base: { type: 'string', default: 'http://localhost:3000' },
    riders: { type: 'string', default: '100' },
    orders: { type: 'string', default: '200' },
    seconds: { type: 'string', default: '60' },
    capacity: { type: 'string', default: '2' },
    secret: { type: 'string', default: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test' },
    'ignore-rate': { type: 'string', default: '0' },
    ride: { type: 'string', default: '2,6' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (flags.help) {
  console.log(HELP);
  process.exit(0);
}

function numberFlag(name: string, raw: string, min: number, max: number): number {
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(n) || n < min || n > max) {
    console.error(`--${name} must be a number from ${min} to ${max}, got "${raw}"`);
    process.exit(1);
  }
  return n;
}

const base = flags.base.replace(/\/+$/, '');
const riderCount = Math.floor(numberFlag('riders', flags.riders, 1, 1000));
const orderCount = Math.floor(numberFlag('orders', flags.orders, 1, 100_000));
const seconds = numberFlag('seconds', flags.seconds, 1, 3600);
const capacity = Math.floor(numberFlag('capacity', flags.capacity, 1, 10));
const ignoreRate = numberFlag('ignore-rate', flags['ignore-rate'], 0, 1);
const [rideMinRaw = '', rideMaxRaw = rideMinRaw] = flags.ride.split(',');
const rideMin = numberFlag('ride', rideMinRaw, 0, 600);
const rideMax = numberFlag('ride', rideMaxRaw, rideMin, 600);
const near: Point = { lat: 12.9716, lng: 77.5946 };

const startedAt = Date.now();
const hardStop = startedAt + (seconds + 60) * 1000;
// The last 15 s before the hard stop are kept for reading every order back.
const workStop = hardStop - 15_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const between = (a: number, b: number) => a + Math.random() * (b - a);

const requestMs: number[] = [];
const errors = new Map<string, number>();
const violations: string[] = [];
const orders = new Map<string, Tracked>();
const riders: Rider[] = [];
const sse = { opened: 0, events: 0, byType: new Map<string, number>() };
const abortStreams = new AbortController();
let ignored = 0;
let unknownAccepts = 0;
let failedPlacements = 0;
let running = true;

const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);

async function call(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const payload = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const t0 = performance.now();
  try {
    const res = await fetch(`${base}/api${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(10_000) });
    const text = await res.text();
    requestMs.push(performance.now() - t0);
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {
      // non-JSON answers are reported through the status code
    }
    const code = res.ok ? '' : `${res.status} ${body?.error?.code ?? 'NO_CODE'}`;
    if (code) bump(errors, code);
    return { status: res.status, body, code };
  } catch (err) {
    const code = (err as Error).name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK';
    bump(errors, code);
    return { status: 0, body: null, code };
  }
}

const retryable = (r: Reply) => r.status === 0 || r.status === 429 || r.status >= 500;

/**
 * Only for calls that are safe to repeat: reads, order creation (same
 * Idempotency-Key), the webhook (same event id) and status changes (checked by
 * re-reading). Waits out about 12 s of a server, database or Redis restart.
 */
async function withRetry(send: () => Promise<Reply>): Promise<Reply> {
  let reply = await send();
  for (let i = 0; i < 7 && retryable(reply) && Date.now() < workStop; i++) {
    await sleep(Math.min(500 * (i + 1), 2000));
    reply = await send();
  }
  return reply;
}

function position(r: Rider): Point {
  if (!r.leg) return r.pos;
  const f = r.leg.ms <= 0 ? 1 : Math.min(1, (Date.now() - r.leg.start) / r.leg.ms);
  r.pos = {
    lat: r.leg.from.lat + (r.leg.to.lat - r.leg.from.lat) * f,
    lng: r.leg.from.lng + (r.leg.to.lng - r.leg.from.lng) * f,
  };
  return r.pos;
}

const ping = (r: Rider) => call('POST', `/riders/${r.id}/location`, { token: r.token, body: position(r) });

async function ride(r: Rider, to: Point, ms: number): Promise<void> {
  r.leg = { from: position(r), to, start: Date.now(), ms };
  await sleep(ms);
  await ping(r);
}

/** True when the order is in `status`, including when an earlier attempt already got it there. */
async function moveStatus(orderId: string, token: string, status: string): Promise<boolean> {
  const reply = await withRetry(() => call('POST', `/orders/${orderId}/status`, { token, body: { status } }));
  if (reply.status === 200) return true;
  const current = await withRetry(() => call('GET', `/orders/${orderId}`, { token }));
  return current.status === 200 && current.body.status === status;
}

async function deliver(r: Rider, o: Tracked): Promise<void> {
  const ms = between(rideMin, rideMax) * 1000;
  await ride(r, o.pickup, ms / 2);
  if (!(await moveStatus(o.id, r.token, 'PICKED_UP'))) return;
  await ride(r, o.dropoff, ms / 2);
  // The server frees the slot as soon as it commits, which can be before we see
  // the reply, so forget the order before sending to avoid a false alarm.
  r.held.delete(o.id);
  if (await moveStatus(o.id, r.token, 'DELIVERED')) o.delivered = true;
  else r.held.add(o.id);
}

async function accept(r: Rider, offerId: string, o: Tracked): Promise<void> {
  let lost = false;
  for (let attempt = 1; ; attempt++) {
    const reply = await call('POST', `/riders/${r.id}/offers/${offerId}/accept`, { token: r.token });
    if (reply.status === 200) break;
    // A refusal is final, unless an earlier attempt may have gone through.
    if (!retryable(reply) && !lost) return;
    lost = true;
    // The reply was lost: ask the order who it belongs to before trying again.
    const current = await withRetry(() => call('GET', `/orders/${o.id}`, { token: o.customer.token }));
    if (current.status !== 200) {
      unknownAccepts++;
      return;
    }
    if (current.body.rider_id === r.id) break;
    if (current.body.rider_id || !retryable(reply) || attempt >= 5 || Date.now() >= workStop) return;
    await sleep(500 * attempt);
  }
  o.accepted.push(r.id);
  o.assignedAt ??= Date.now();
  if (o.accepted.length > 1) violations.push(`order ${o.id} accepted ${o.accepted.length} times (${o.accepted.join(', ')})`);
  r.held.add(o.id);
  if (r.held.size > r.capacity) violations.push(`rider ${r.id} holds ${r.held.size} orders, capacity ${r.capacity}`);
  void deliver(r, o);
}

async function pollOffers(r: Rider): Promise<void> {
  await sleep(Math.random() * 1000);
  while (running) {
    const reply = await call('GET', `/riders/${r.id}/offers`, { token: r.token });
    for (const offer of reply.body?.offers ?? []) {
      const o = orders.get(offer.order_id);
      if (!o || r.seen.has(offer.offer_id)) continue;
      r.seen.add(offer.offer_id);
      o.offeredAt ??= Date.now();
      if (Math.random() < ignoreRate) ignored++;
      else await accept(r, offer.offer_id, o);
    }
    await sleep(between(850, 1150));
  }
}

async function pingLoop(r: Rider): Promise<void> {
  await sleep(Math.random() * 5000);
  while (running) {
    await ping(r);
    await sleep(5000);
  }
}

async function track(o: Tracked): Promise<void> {
  try {
    const url = `${base}/api/orders/${o.id}/track?token=${encodeURIComponent(o.customer.token)}`;
    const res = await fetch(url, { headers: { accept: 'text/event-stream' }, signal: abortStreams.signal });
    if (!res.ok || !res.body) {
      bump(errors, `${res.status} SSE`);
      return;
    }
    sse.opened++;
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const messages = buffer.split('\n\n');
      buffer = messages.pop() ?? '';
      for (const message of messages) {
        const data = message.split('\n').find((line) => line.startsWith('data:'));
        if (!data) continue;
        sse.events++;
        bump(sse.byType, JSON.parse(data.slice(5)).type ?? 'unknown');
      }
    }
  } catch (err) {
    if (!abortStreams.signal.aborted) bump(errors, `SSE ${(err as Error).name}`);
  }
}

function signature(raw: string): string {
  const t = Math.floor(Date.now() / 1000);
  return `t=${t},v1=${createHmac('sha256', flags.secret).update(`${t}.${raw}`).digest('hex')}`;
}

async function placeOrder(customer: Actor, restaurant: Actor, withStream: boolean): Promise<void> {
  const angle = Math.random() * 2 * Math.PI;
  const km = between(1, 3);
  const dropoff = {
    lat: near.lat + (km / 111.32) * Math.cos(angle),
    lng: near.lng + (km / (111.32 * Math.cos((near.lat * Math.PI) / 180))) * Math.sin(angle),
  };
  const key = randomUUID();
  const created = await withRetry(() =>
    call('POST', '/orders', {
      token: customer.token,
      headers: { 'idempotency-key': key },
      body: { restaurant_id: restaurant.id, items: [{ name: 'Masala dosa', quantity: 2, price: 120 }], dropoff },
    }),
  );
  if (created.status !== 201 && created.status !== 200) {
    failedPlacements++;
    return;
  }
  const order = created.body as Order;
  const o: Tracked = { id: order.id, customer, restaurant, pickup: order.pickup, dropoff, delivered: false, accepted: [] };
  orders.set(o.id, o);
  if (withStream) void track(o);

  const raw = JSON.stringify({ id: `evt_sim_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: order.total } });
  const paid = await withRetry(() => call('POST', '/payments/webhook', { raw, headers: { 'x-signature': signature(raw) } }));
  if (paid.status !== 200) return;

  await sleep(between(500, 2000));
  const sent = Date.now();
  if (await moveStatus(o.id, restaurant.token, 'READY')) o.readyAt = sent;
}

/** Runs `fn` over the items with at most `width` in flight. */
async function inParallel<T>(items: T[], width: number, fn: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]!);
    }),
  );
}

function stats(values: number[], unit: 'ms' | 's'): string {
  if (values.length === 0) return 'no samples';
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
  const show = (v: number) => (unit === 'ms' ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(2)} s`);
  return `p50 ${show(at(0.5))}, p95 ${show(at(0.95))}, max ${show(sorted.at(-1)!)} (n=${sorted.length})`;
}

function report(problems: string[]): void {
  const all = [...orders.values()];
  const gap = (end: 'offeredAt' | 'assignedAt') =>
    all.flatMap((o) => (o.readyAt && o[end] ? [Math.max(0, o[end] - o.readyAt)] : []));
  const list = (m: Map<string, number>) => [...m].map(([k, v]) => `${k}: ${v}`).join(', ') || 'none';

  console.log(`\n--- summary (${((Date.now() - startedAt) / 1000).toFixed(0)} s) ---`);
  console.log(`orders      requested ${orderCount}, placed ${all.length}, ready ${all.filter((o) => o.readyAt).length}, assigned ${all.filter((o) => o.accepted.length).length}, delivered ${all.filter((o) => o.delivered).length}`);
  console.log(`riders      ${riders.length}, capacity ${capacity}, offers ignored ${ignored}, accepts with unknown outcome ${unknownAccepts}`);
  console.log(`tracking    ${sse.opened} streams, ${sse.events} events (${list(sse.byType)})`);
  console.log(`ready->offer     ${stats(gap('offeredAt'), 's')}   includes the ~1 s offer poll`);
  console.log(`ready->assigned  ${stats(gap('assignedAt'), 's')}`);
  console.log(`http requests    ${stats(requestMs, 'ms')}`);
  console.log(`http errors      ${list(errors)}`);
  for (const p of problems.slice(0, 20)) console.log(`violation: ${p}`);
  if (problems.length > 20) console.log(`... and ${problems.length - 20} more`);
  console.log(problems.length === 0 ? 'PASS' : `FAIL (${problems.length} problem${problems.length === 1 ? '' : 's'})`);
}

async function main(): Promise<number> {
  const customerCount = Math.min(1000, Math.max(10, Math.ceil(orderCount / 10)));
  const actors = await call('POST', '/eval/actors', {
    body: { riders: riderCount, restaurants: 10, customers: customerCount, near, rider_capacity: capacity },
  });
  if (actors.status !== 200 && actors.status !== 201) {
    console.error(`Could not create actors at ${base}: ${actors.code}`);
    console.error('Check that the server is running and EVAL_HOOKS_ENABLED=true.\nFAIL');
    return 1;
  }
  const { restaurants, customers } = actors.body as { restaurants: Actor[]; customers: Actor[] };
  for (const r of actors.body.riders as (Actor & { capacity: number })[]) {
    const pos = { lat: near.lat + between(-0.02, 0.02), lng: near.lng + between(-0.02, 0.02) };
    riders.push({ ...r, pos, leg: null, held: new Set(), seen: new Set() });
  }
  console.log(`${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers against ${base}`);

  // Riders are offline until their first ping, so ping everyone before ordering.
  await inParallel(riders, 50, ping);
  for (const r of riders) {
    void pingLoop(r);
    void pollOffers(r);
  }

  const first = Date.now();
  const interval = (seconds * 1000) / orderCount;
  const placing: Promise<void>[] = [];
  for (let i = 0; i < orderCount && Date.now() < workStop; i++) {
    const wait = first + i * interval - Date.now();
    if (wait > 0) await sleep(wait);
    placing.push(placeOrder(customers[i % customers.length]!, restaurants[i % restaurants.length]!, i < 5));
  }
  console.log(`placed the last order at ${((Date.now() - startedAt) / 1000).toFixed(0)} s, waiting for deliveries`);

  await Promise.race([Promise.all(placing), sleep(Math.max(0, workStop - Date.now()))]);
  while (Date.now() < workStop && [...orders.values()].some((o) => !o.delivered)) await sleep(500);
  running = false;
  abortStreams.abort();

  const problems: string[] = [];
  await inParallel([...orders.values()], 20, async (o) => {
    const reply = await withRetry(() => call('GET', `/orders/${o.id}`, { token: o.customer.token }));
    if (reply.status !== 200) {
      problems.push(`order ${o.id} could not be read back: ${reply.code}`);
      return;
    }
    const riderId = (reply.body as Order).rider_id;
    const expected = o.accepted[0] ?? null;
    if (riderId === expected) {
      if (!riderId) problems.push(`order ${o.id} never got a rider (status ${reply.body.status})`);
    } else {
      problems.push(`order ${o.id} has rider_id ${riderId}, but the accept was by ${expected ?? 'nobody'}`);
    }
  });
  if (orders.size < orderCount) {
    problems.push(`only ${orders.size} of ${orderCount} orders were placed (${failedPlacements} requests failed)`);
  }
  problems.unshift(...violations);
  report(problems);
  return problems.length === 0 ? 0 : 1;
}

setTimeout(() => {
  report([...violations, `hard deadline of ${seconds + 60} s reached before the checks finished`]);
  process.exit(1);
}, hardStop - Date.now());

// Rider loops and rides may still be sleeping, so exit explicitly.
// The short pause lets aborted sockets close first: Node on Windows asserts otherwise.
const exitCode = await main();
setTimeout(() => process.exit(exitCode), 100);
