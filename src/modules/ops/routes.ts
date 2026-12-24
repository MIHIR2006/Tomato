import { asc, inArray, notInArray } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db } from '../../db/client.ts';
import { ORDER_STATUSES, orderEvents, orders, type OrderEventRow } from '../../db/schema.ts';
import { errorResponses } from '../../lib/errors.ts';
import { requireRole } from '../../plugins/auth.ts';
import { getSurge } from '../dispatch/engine.ts';
import { DELAY_REASONS } from '../support/delay.ts';
import { gatherFacts } from '../support/tools.ts';

const SCAN_LIMIT = 500;

const DelayedOrder = z.object({
  order_id: z.string(),
  status: z.enum(ORDER_STATUSES),
  rider_id: z.string().nullable(),
  reason: z.enum(DELAY_REASONS),
  is_late: z.boolean(),
  minutes_late: z.number(),
  explanation: z.string(),
  eta_minutes: z.number().nullable(),
  promised_at: z.string().nullable(),
});

export const opsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/ops/delays',
    {
      schema: {
        tags: ['ops'],
        summary: 'Late or at-risk orders with the classified reason',
        querystring: z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }),
        response: {
          200: z.object({ orders: z.array(DelayedOrder), counts: z.record(z.string(), z.number()) }),
          ...errorResponses(400, 401, 403),
        },
      },
      preValidation: requireRole('admin'),
    },
    async (req) => {
      const active = await db
        .select()
        .from(orders)
        .where(notInArray(orders.status, ['DELIVERED', 'CANCELLED']))
        .orderBy(asc(orders.createdAt))
        .limit(SCAN_LIMIT);
      const events = active.length
        ? await db
            .select()
            .from(orderEvents)
            .where(inArray(orderEvents.orderId, active.map((o) => o.id)))
        : [];
      const byOrder = new Map<string, OrderEventRow[]>();
      for (const e of events) {
        const list = byOrder.get(e.orderId);
        if (list) list.push(e);
        else byOrder.set(e.orderId, [e]);
      }
      const now = new Date();
      const checked = await Promise.all(
        active.map(async (order) => ({ order, facts: await gatherFacts(order, byOrder.get(order.id) ?? [], now) })),
      );
      // Unpaid orders are only listed once they have actually missed a promise.
      const flagged = checked.filter(
        ({ facts: { delay } }) => delay.is_late || (delay.reason !== 'ON_TIME' && delay.reason !== 'PAYMENT_PENDING'),
      );
      flagged.sort((a, b) => b.facts.delay.minutes_late - a.facts.delay.minutes_late);
      const counts: Record<string, number> = {};
      for (const { facts } of flagged) counts[facts.delay.reason] = (counts[facts.delay.reason] ?? 0) + 1;
      return {
        orders: flagged.slice(0, req.query.limit).map(({ order, facts }) => ({
          order_id: order.id,
          status: order.status,
          rider_id: order.riderId,
          reason: facts.delay.reason,
          is_late: facts.delay.is_late,
          minutes_late: facts.delay.minutes_late,
          explanation: facts.delay.explanation,
          eta_minutes: facts.eta_minutes,
          promised_at: order.promisedAt?.toISOString() ?? null,
        })),
        counts,
      };
    },
  );

  app.get(
    '/ops/surge',
    {
      schema: {
        tags: ['ops'],
        summary: 'Waiting orders against free rider slots',
        response: {
          200: z.object({
            surge: z.number(),
            waiting_orders: z.number(),
            free_slots: z.number(),
            online_riders: z.number(),
            radius_km: z.number(),
          }),
          ...errorResponses(401, 403),
        },
      },
      preValidation: requireRole('admin'),
    },
    async () => getSurge(),
  );
};
