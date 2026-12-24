import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { subscribe } from 'node:diagnostics_channel';
import { db } from '../../db/client.ts';
import { OFFER_STATUSES, ORDER_STATUSES } from '../../db/schema.ts';
import { countOnlineRiders } from '../riders/location.ts';
import { cached } from './cache.ts';
import { countWaitingOrders, dispatchQueueDepth } from './stats.ts';

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

type Series = { labels: string; count: number; sum: number; buckets: number[] };
const requests = new Map<string, Series>();

const escapeLabel = (v: string) => v.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');
const labelsOf = (pairs: Record<string, string>) =>
  Object.entries(pairs).map(([k, v]) => `${k}="${escapeLabel(v)}"`).join(',');

function record(method: string, route: string, status: number, secs: number): void {
  const labels = labelsOf({ method, route, status: `${Math.floor(status / 100)}xx` });
  let series = requests.get(labels);
  if (!series) requests.set(labels, (series = { labels, count: 0, sum: 0, buckets: BUCKETS.map(() => 0) }));
  series.count++;
  series.sum += secs;
  BUCKETS.forEach((le, i) => {
    if (secs <= le) series.buckets[i]!++;
  });
}

/*
 * A hook added by a plugin only reaches routes registered after it, and /metrics is
 * registered last. Fastify announces every new instance on this channel, before any
 * route exists, so the hook added here sees all of them.
 */
subscribe('fastify.initialization', (message) => {
  const { fastify } = message as { fastify: FastifyInstance };
  fastify.addHook('onResponse', (req, reply, done) => {
    // The route pattern, never the URL: ids would make a new series for every order.
    record(METHODS.has(req.method) ? req.method : 'OTHER', req.routeOptions.url ?? 'unmatched', reply.statusCode, reply.elapsedTime / 1000);
    done();
  });
});

type Sample = [labels: Record<string, string>, value: number];

function metric(out: string[], name: string, type: 'gauge' | 'counter', help: string, samples: Sample[]): void {
  out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
  for (const [labels, value] of samples) {
    const l = labelsOf(labels);
    out.push(`${name}${l ? `{${l}}` : ''} ${value}`);
  }
}

async function byStatus(table: 'orders' | 'offers', statuses: readonly string[]): Promise<Sample[]> {
  const { rows } = await db.execute<{ status: string; n: number }>(
    sql`SELECT status, count(*)::int AS n FROM ${sql.identifier(table)} GROUP BY status`,
  );
  const counts = new Map(rows.map((r) => [r.status, r.n]));
  return statuses.map((status) => [{ status }, counts.get(status) ?? 0]);
}

const domainGauges = cached(5_000, async () => {
  const [orders, offers, waiting, online, depth] = await Promise.all([
    byStatus('orders', ORDER_STATUSES),
    byStatus('offers', OFFER_STATUSES),
    countWaitingOrders(),
    countOnlineRiders(),
    dispatchQueueDepth(),
  ]);
  const out: string[] = [];
  metric(out, 'tomato_orders', 'gauge', 'Orders by status', orders);
  metric(out, 'tomato_offers', 'gauge', 'Dispatch offers by status', offers);
  metric(out, 'tomato_orders_waiting', 'gauge', 'READY orders without a rider', [[{}, waiting]]);
  metric(out, 'tomato_riders_online', 'gauge', 'Riders seen recently', [[{}, online]]);
  metric(out, 'tomato_dispatch_queue_depth', 'gauge', 'Dispatch jobs waiting or running', [[{}, depth]]);
  return out;
});

export async function renderMetrics(): Promise<string> {
  const out: string[] = [];
  metric(out, 'process_uptime_seconds', 'gauge', 'Seconds since the process started', [[{}, process.uptime()]]);
  const mem = process.memoryUsage();
  metric(out, 'process_resident_memory_bytes', 'gauge', 'Resident memory', [[{}, mem.rss]]);
  metric(out, 'nodejs_heap_used_bytes', 'gauge', 'Used heap', [[{}, mem.heapUsed]]);

  metric(out, 'http_requests_total', 'counter', 'HTTP requests', []);
  for (const s of requests.values()) out.push(`http_requests_total{${s.labels}} ${s.count}`);
  out.push('# HELP http_request_duration_seconds HTTP request duration', '# TYPE http_request_duration_seconds histogram');
  for (const s of requests.values()) {
    BUCKETS.forEach((le, i) => out.push(`http_request_duration_seconds_bucket{${s.labels},le="${le}"} ${s.buckets[i]}`));
    out.push(
      `http_request_duration_seconds_bucket{${s.labels},le="+Inf"} ${s.count}`,
      `http_request_duration_seconds_sum{${s.labels}} ${s.sum}`,
      `http_request_duration_seconds_count{${s.labels}} ${s.count}`,
    );
  }
  // With a dependency down, the process metrics are still worth scraping.
  const domain = await domainGauges().catch(() => []);
  return `${[...out, ...domain].join('\n')}\n`;
}
