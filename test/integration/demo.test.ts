import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.ts';
import { config } from '../../src/config.ts';
import { db } from '../../src/db/client.ts';
import { orders } from '../../src/db/schema.ts';
import { closeDispatchQueue } from '../../src/modules/dispatch/queue.ts';
import { haversineKm } from '../../src/lib/geo.ts';
import { DEMO_CENTRE } from '../../src/modules/demo/city.ts';
import { ahmedabadStreets } from '../../src/modules/demo/streets.ts';
import { startDispatchWorker } from '../../src/modules/dispatch/worker.ts';
import { findNearbyRiders } from '../../src/modules/riders/location.ts';
import { closeHub } from '../../src/modules/tracking/hub.ts';
import { seedOrder, waitFor } from '../helpers.ts';

let app: App;
let base: string;
let worker: Awaited<ReturnType<typeof startDispatchWorker>>;
const offerTtl = config.OFFER_TTL_MS;

beforeAll(async () => {
  config.OFFER_TTL_MS = 2_000; // so that an ignored offer expires within a short run
  app = await buildApp();
  base = await app.listen({ port: 0, host: '127.0.0.1' });
  worker = await startDispatchWorker();
});
afterAll(async () => {
  config.OFFER_TTL_MS = offerTtl;
  await app.close();
  await worker.close();
  await closeDispatchQueue();
  await closeHub();
});

const post = (url: string, payload?: object) => app.inject({ method: 'POST', url, ...(payload ? { payload } : {}) });

/** Collects every message until the returned function is called. */
async function watch(headers: Record<string, string> = {}) {
  const abort = new AbortController();
  const res = await fetch(`${base}/api/demo/stream`, { signal: abort.signal, headers });
  const messages: any[] = [];
  const reading = (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body!) {
      buffer += decoder.decode(chunk, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop()!;
      for (const part of parts) {
        const line = part.split('\n').find((l) => l.startsWith('data: '));
        if (line) messages.push(JSON.parse(line.slice(6)));
      }
    }
  })().catch(() => {});
  return {
    res,
    messages,
    async close() {
      abort.abort();
      await reading;
    },
  };
}

describe('demo page', () => {
  it.each([
    ['/demo', 'text/html'],
    ['/demo/walkthrough', 'text/html'],
    ['/demo/demo.css', 'text/css'],
    ['/demo/demo.js', 'text/javascript'],
    ['/demo/map.js', 'text/javascript'],
  ])('serves %s', async (url, type) => {
    const res = await app.inject(url);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain(type);
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.body.length).toBeGreaterThan(200);
  });

  it.each(['/demo/nope.js', '/demo/../package.json', '/demo/%2e%2e%2fpackage.json', '/demo/demo.html'])('404 for %s', async (url) => {
    const res = await app.inject(url);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });
});

describe('page weight', () => {
  const size = async (url: string, encoding: string) => (await app.inject({ url, headers: { 'accept-encoding': encoding } })).rawPayload.length;

  it.each([
    ['/demo/ahmedabad.json', 110_000],
    ['/demo/demo.js', 15_000],
    ['/docs/static/swagger-ui-bundle.js', 520_000],
  ])('sends %s compressed', async (url, most) => {
    const plain = await size(url, 'identity');
    for (const encoding of ['gzip', 'br, gzip;q=0.5']) {
      const res = await app.inject({ url, headers: { 'accept-encoding': encoding } });
      expect(res.headers['content-encoding']).toBe(encoding.split(',')[0]);
      expect(res.rawPayload.length).toBeLessThan(plain / 2.5);
      expect(res.rawPayload.length).toBeLessThan(most);
    }
  });

  it('does not send a file again that the browser already has', async () => {
    const first = await app.inject('/demo/ahmedabad.json');
    const again = await app.inject({ url: '/demo/ahmedabad.json', headers: { 'if-none-match': String(first.headers.etag) } });
    expect([again.statusCode, again.rawPayload.length]).toEqual([304, 0]);
    expect((await app.inject('/fonts/khand-latin-600.woff2')).headers['cache-control']).toContain('immutable');
  });

  it('respects a client that refuses compression', async () => {
    const res = await app.inject({ url: '/demo/demo.css', headers: { 'accept-encoding': 'br;q=0, identity' } });
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body).toContain('.map-base');
  });

  it('loads nothing from other sites', async () => {
    for (const url of ['/demo', '/demo/walkthrough', '/demo/demo.css', '/demo/map.js', '/demo/demo.js', '/fonts.css']) {
      const { body } = await app.inject(url);
      const outside = [...body.matchAll(/(?:src|href)="(https?:[^"]+)"|url\(['"]?(https?:[^'")]+)|fetch\('(https?:[^']+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
      expect(outside.filter((u) => !u.startsWith('https://www.openstreetmap.org/copyright'))).toEqual([]);
    }
  });
});

describe('demo stream', () => {
  it('gives one address at most 10 streams, and the place back on disconnect', async () => {
    const own = { 'x-real-ip': '203.0.113.7' };
    const streams = await Promise.all(Array.from({ length: 10 }, () => watch(own)));
    expect(streams.map((s) => s.res.status)).toEqual(Array(10).fill(200));

    const refused = await fetch(`${base}/api/demo/stream`, { headers: own });
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: { code: 'TOO_MANY_STREAMS' } });
    const other = await watch({ 'x-real-ip': '203.0.113.8' });
    expect(other.res.status).toBe(200);

    await streams.pop()!.close();
    const again = await waitFor(async () => {
      const s = await watch(own);
      if (s.res.status === 200) return s;
      await s.close();
      return null;
    });
    await Promise.all([...streams, other, again].map((s) => s.close()));
  });
});

describe('demo run', () => {
  it('rejects a run that is too large', async () => {
    for (const body of [{ riders: 61 }, { orders: 151 }, { seconds: 5 }, { riders: 0 }]) {
      const res = await post('/api/demo/run', body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('delivers every order through the API, streams it, and breaks no guarantee', { timeout: 110_000 }, async () => {
    const early = await watch();
    expect(early.res.headers.get('content-type')).toContain('text/event-stream');
    await waitFor(async () => early.messages.length > 0);
    expect(early.messages[0]).toMatchObject({ type: 'snapshot', run: null, orders: [] });

    // Left behind by a run that a restart cut off, next to an order that is none of our business.
    const forgotten = await seedOrder({ status: 'READY', pickup: DEMO_CENTRE, overrides: { dropAddress: 'Tomato Live demo city' } });
    const foreign = await seedOrder({ status: 'READY', pickup: { lat: 12.9716, lng: 77.5946 } });

    const started = await post('/api/demo/run', { riders: 5, orders: 6, seconds: 20 });
    expect(started.statusCode).toBe(202);
    const runId = started.json().run_id;

    const second = await post('/api/demo/run', { riders: 5, orders: 6 });
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toMatchObject({ code: 'DEMO_RUNNING', details: { run_id: runId } });

    const kinds = () => new Set(early.messages.filter((m) => m.type === 'events').flatMap((m) => m.items.map((i: any) => i.kind)));
    await waitFor(async () => kinds().has('offer_accepted'), 30_000);

    // Whoever comes late starts from the full picture.
    const late = await watch();
    await waitFor(async () => late.messages.length > 0);
    expect(late.messages[0].run.id).toBe(runId);
    expect(late.messages[0].riders).toHaveLength(5);
    expect(late.messages[0].orders.length).toBeGreaterThan(0);
    expect(late.messages[0].items.length).toBeGreaterThan(0);

    const end = await waitFor(async () => early.messages.find((m) => m.type === 'run' && m.run.ended_at), 80_000, 200);
    await waitFor(async () => late.messages.some((m) => m.type === 'run' && m.run.ended_at));
    await Promise.all([early.close(), late.close()]);
    // Each viewer sees every event exactly once, whenever they joined.
    for (const { messages } of [early, late]) {
      const seqs = messages.flatMap((m) => (m.items ?? []).map((i: any) => i.seq));
      expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    }
    expect(end.run).toMatchObject({ id: runId, state: 'finished', error: null });

    expect([...kinds()]).toEqual(
      expect.arrayContaining(['placed', 'paid', 'ready', 'offer_sent', 'offer_accepted', 'offer_expired', 'refused', 'picked_up', 'delivered']),
    );
    const moves = early.messages.filter((m) => m.type === 'riders');
    expect(moves.length).toBeGreaterThan(5);
    expect(moves.at(-1).riders[0]).toMatchObject({ lat: expect.any(Number), lng: expect.any(Number) });

    // Riders keep to the streets, and their way ends at the door they are heading for.
    const sightings = moves.flatMap((m) => m.riders);
    for (const r of sightings) expect(haversineKm(r, ahmedabadStreets().snap(r))).toBeLessThan(0.05);
    const placed = new Map(early.messages.filter((m) => m.type === 'events').flatMap((m) => m.orders.map((o: any) => [o.id, o])));
    const heading = sightings.filter((r) => r.next && placed.has(r.next.order_id));
    expect(heading.length).toBeGreaterThan(5);
    for (const r of heading) {
      const order: any = placed.get(r.next.order_id);
      const door = r.next.to === 'pickup' ? order.pickup : order.dropoff;
      const [lat, lng] = r.way.at(-1);
      expect(haversineKm({ lat, lng }, door)).toBeLessThan(0.003);
    }

    const allStats = early.messages.filter((m) => m.type === 'stats').map((m) => m.stats);
    for (const s of allStats) expect(s).toMatchObject({ double_assigned: 0, over_capacity: 0 });
    const last = allStats.at(-1);
    expect(last).toMatchObject({ orders: 6, assigned: 6, by_status: { DELIVERED: 6 }, failed_requests: {} });
    expect(last.ready_to_assigned_ms.p50).toBeGreaterThan(0);
    expect(last.refused.too_late).toBeGreaterThan(0);

    const statusOf = async (id: string) => (await db.query.orders.findFirst({ where: eq(orders.id, id) }))!.status;
    expect(await statusOf(forgotten.id)).toBe('CANCELLED');
    expect(await statusOf(foreign.id)).toBe('READY');

    // The riders of a finished run must not get the next run's offers.
    await waitFor(async () => (await findNearbyRiders(DEMO_CENTRE, config.DISPATCH_MAX_RADIUS_KM, 10)).length === 0);

    // Nobody's tokens travel on a public stream.
    expect(JSON.stringify(early.messages)).not.toContain('eyJ');
  });

  it('stops on request and leaves nothing for dispatch to do', { timeout: 40_000 }, async () => {
    const viewer = await watch();
    expect((await post('/api/demo/run', { riders: 2, orders: 60, seconds: 20 })).statusCode).toBe(202);
    await waitFor(async () => viewer.messages.some((m) => m.type === 'events' && m.items.some((i: any) => i.kind === 'offer_sent')), 20_000);
    expect((await post('/api/demo/stop')).json()).toMatchObject({ stopping: true });
    const end = await waitFor(async () => viewer.messages.find((m) => m.type === 'run' && m.run.ended_at), 15_000);
    await viewer.close();
    expect(end.run.state).toBe('stopped');

    const ids = [...new Set(viewer.messages.flatMap((m) => (m.orders ?? []).map((o: any) => o.id)))] as string[];
    expect(ids.length).toBeGreaterThan(0);
    const waiting = await db.$count(orders, sql`${inArray(orders.id, ids)} AND ${orders.status} IN ('ACCEPTED', 'READY')`);
    expect(waiting).toBe(0);
    expect((await post('/api/demo/stop')).json()).toMatchObject({ stopping: false });
  });
});
