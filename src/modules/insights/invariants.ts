import { sql, type SQL } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import { cached } from './cache.ts';

/** Each query returns one row per offending record, counted from the base rows. */
const CHECKS: Array<{ name: string; description: string; offenders: SQL }> = [
  {
    name: 'one_accepted_offer_per_order',
    description: 'No order has more than one accepted offer',
    offenders: sql`SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1`,
  },
  {
    name: 'rider_matches_accepted_offer',
    description: "An order's rider is exactly the rider of its accepted offer",
    offenders: sql`
      SELECT o.id FROM orders o
      LEFT JOIN offers f ON f.order_id = o.id AND f.status = 'ACCEPTED'
      WHERE o.rider_id IS DISTINCT FROM f.rider_id`,
  },
  {
    name: 'rider_within_capacity',
    description: 'No rider carries more orders than their capacity',
    offenders: sql`
      SELECT r.id FROM riders r
      JOIN orders o ON o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP')
      GROUP BY r.id HAVING count(*) > r.capacity`,
  },
  {
    name: 'active_orders_counter_matches',
    description: "Each rider's active_orders equals the orders actually assigned to them",
    offenders: sql`
      SELECT r.id FROM riders r
      LEFT JOIN (
        SELECT rider_id, count(*) AS n FROM orders
        WHERE status IN ('READY', 'PICKED_UP') AND rider_id IS NOT NULL GROUP BY rider_id
      ) c ON c.rider_id = r.id
      WHERE r.active_orders <> coalesce(c.n, 0)`,
  },
  {
    name: 'pending_offers_counter_matches',
    description: "Each rider's pending_offers equals their pending offers",
    offenders: sql`
      SELECT r.id FROM riders r
      LEFT JOIN (SELECT rider_id, count(*) AS n FROM offers WHERE status = 'PENDING' GROUP BY rider_id) c
        ON c.rider_id = r.id
      WHERE r.pending_offers <> coalesce(c.n, 0)`,
  },
  {
    name: 'accepted_orders_are_paid',
    description: 'No order moved past PLACED without a successful payment',
    offenders: sql`SELECT id FROM orders WHERE status NOT IN ('PLACED', 'CANCELLED') AND payment_status <> 'PAID'`,
  },
  {
    name: 'unique_idempotency_keys',
    description: 'No customer has two orders for one Idempotency-Key',
    offenders: sql`SELECT customer_id FROM orders GROUP BY customer_id, idempotency_key HAVING count(*) > 1`,
  },
];

type Totals = { orders: number; assigned: number; delivered: number; offers: number; riders: number };

export const getInvariants = cached(1_000, () =>
  // One snapshot for every check: a system that keeps moving cannot cause a false alarm.
  db.transaction(
    async (tx) => {
      const checks = [];
      for (const { name, description, offenders } of CHECKS) {
        const { rows } = await tx.execute<{ violations: number }>(
          sql`SELECT count(*)::int AS violations FROM (${offenders}) AS offending`,
        );
        const { violations } = rows[0]!;
        checks.push({ name, description, violations, ok: violations === 0 });
      }
      const { rows } = await tx.execute<Totals>(sql`
        SELECT count(*)::int AS orders,
               count(rider_id)::int AS assigned,
               count(*) FILTER (WHERE status = 'DELIVERED')::int AS delivered,
               (SELECT count(*) FROM offers)::int AS offers,
               (SELECT count(*) FROM riders)::int AS riders
        FROM orders`);
      return { ok: checks.every((c) => c.ok), checked_at: new Date().toISOString(), checks, totals: rows[0]! };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  ),
);
