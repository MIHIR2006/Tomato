import { sql } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import { redis } from '../../redis.ts';
import { DISPATCH_QUEUE } from '../dispatch/queue.ts';
import { countOnlineRiders } from '../riders/location.ts';
import { cached } from './cache.ts';

/** Jobs ready to run or running. Delayed jobs are mostly offer timeouts, not a backlog. */
export async function dispatchQueueDepth(): Promise<number> {
  const key = (part: string) => `bull:${DISPATCH_QUEUE}:${part}`;
  const replies = await redis.pipeline().llen(key('wait')).llen(key('active')).zcard(key('prioritized')).exec();
  return (replies ?? []).reduce((sum, [err, n]) => {
    if (err) throw err;
    return sum + Number(n);
  }, 0);
}

export async function countWaitingOrders(): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM orders WHERE status = 'READY' AND rider_id IS NULL`,
  );
  return rows[0]!.n;
}

type Row = Record<
  | 'ready' | 'assigned' | 'offers' | 'assigned_offers' | 'expired' | 'rejected'
  | 'offer_n' | 'offer_p50' | 'offer_p95' | 'offer_max'
  | 'assign_p50' | 'assign_p95' | 'assign_max',
  number | null
>;

const round = (v: number | null) => (v === null ? null : Math.round(v * 1000) / 1000);
const ratio = (part: number, whole: number) => (whole === 0 ? 0 : round(part / whole)!);

async function readStats(minutes: number) {
  const [{ rows }, waiting, online, depth] = await Promise.all([
    // The cohort is the orders that became READY inside the window; offers are theirs.
    db.execute<Row>(sql`
      WITH ready AS (
        SELECT order_id, min(at) AS ready_at FROM order_events
        WHERE type = 'STATUS_CHANGED' AND to_status = 'READY' AND at >= now() - make_interval(mins => ${minutes}::int)
        GROUP BY order_id
      ), per_order AS (
        -- greatest() skips NULLs: without the CASE an order still waiting would count as 0 s.
        SELECT CASE WHEN f.first_offer IS NOT NULL THEN greatest(0, extract(epoch FROM f.first_offer - r.ready_at)) END::float8 AS to_offer,
               CASE WHEN o.assigned_at IS NOT NULL THEN greatest(0, extract(epoch FROM o.assigned_at - r.ready_at)) END::float8 AS to_assign,
               o.assigned_at, f.offers, f.expired, f.rejected
        FROM ready r
        JOIN orders o ON o.id = r.order_id
        CROSS JOIN LATERAL (
          SELECT min(created_at) AS first_offer,
                 count(*) AS offers,
                 count(*) FILTER (WHERE status = 'EXPIRED') AS expired,
                 count(*) FILTER (WHERE status = 'REJECTED') AS rejected
          FROM offers WHERE order_id = r.order_id
        ) f
      )
      SELECT count(*)::int AS ready,
             count(assigned_at)::int AS assigned,
             coalesce(sum(offers), 0)::int AS offers,
             coalesce(sum(offers) FILTER (WHERE assigned_at IS NOT NULL), 0)::int AS assigned_offers,
             coalesce(sum(expired), 0)::int AS expired,
             coalesce(sum(rejected), 0)::int AS rejected,
             count(to_offer)::int AS offer_n,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY to_offer) AS offer_p50,
             percentile_cont(0.95) WITHIN GROUP (ORDER BY to_offer) AS offer_p95,
             max(to_offer) AS offer_max,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY to_assign) AS assign_p50,
             percentile_cont(0.95) WITHIN GROUP (ORDER BY to_assign) AS assign_p95,
             max(to_assign) AS assign_max
      FROM per_order`),
    countWaitingOrders(),
    countOnlineRiders(),
    dispatchQueueDepth(),
  ]);
  const r = rows[0]!;
  return {
    window_minutes: minutes,
    generated_at: new Date().toISOString(),
    orders_ready: r.ready!,
    orders_offered: r.offer_n!,
    orders_assigned: r.assigned!,
    seconds_to_first_offer: { p50: round(r.offer_p50), p95: round(r.offer_p95), max: round(r.offer_max) },
    seconds_to_assignment: { p50: round(r.assign_p50), p95: round(r.assign_p95), max: round(r.assign_max) },
    offers: r.offers!,
    offers_per_assignment: r.assigned ? ratio(r.assigned_offers!, r.assigned) : null,
    expired_share: ratio(r.expired!, r.offers!),
    rejected_share: ratio(r.rejected!, r.offers!),
    waiting_orders: waiting,
    online_riders: online,
    dispatch_queue_depth: depth,
  };
}

/** One cache per window size; minutes is bounded to 1..1440 by the route. */
const byWindow = new Map<number, () => ReturnType<typeof readStats>>();

export function getDispatchStats(minutes: number) {
  let load = byWindow.get(minutes);
  if (!load) byWindow.set(minutes, (load = cached(1_000, () => readStats(minutes))));
  return load();
}
