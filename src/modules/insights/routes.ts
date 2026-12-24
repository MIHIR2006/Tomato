import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { OFFER_STATUSES, ORDER_STATUSES } from '../../db/schema.ts';
import { errorResponses } from '../../lib/errors.ts';
import { actorOf, requireRole } from '../../plugins/auth.ts';
import { getOrderFor } from '../orders/service.ts';
import { explainDispatch } from './explain.ts';
import { getInvariants } from './invariants.ts';
import { renderMetrics } from './metrics.ts';
import { getDispatchStats } from './stats.ts';

/** Few windows, so that a public endpoint has few cache entries to miss. */
const STATS_WINDOWS = [1, 5, 15, 60, 360, 1440];

const Percentiles = z.object({ p50: z.number().nullable(), p95: z.number().nullable(), max: z.number().nullable() });

const Invariants = z.object({
  ok: z.boolean(),
  checked_at: z.string(),
  checks: z.array(z.object({ name: z.string(), description: z.string(), violations: z.number(), ok: z.boolean() })),
  totals: z.object({
    orders: z.number(),
    assigned: z.number(),
    delivered: z.number(),
    offers: z.number(),
    riders: z.number(),
  }),
});

const DispatchStats = z.object({
  window_minutes: z.number(),
  generated_at: z.string(),
  orders_ready: z.number(),
  orders_offered: z.number(),
  orders_assigned: z.number(),
  seconds_to_first_offer: Percentiles,
  seconds_to_assignment: Percentiles,
  offers: z.number(),
  offers_per_assignment: z.number().nullable(),
  expired_share: z.number(),
  rejected_share: z.number(),
  waiting_orders: z.number(),
  online_riders: z.number(),
  dispatch_queue_depth: z.number(),
});

const Explanation = z.object({
  order_id: z.string(),
  status: z.enum(ORDER_STATUSES),
  rider_id: z.string().nullable(),
  offers: z.array(
    z.object({
      offer_id: z.string(),
      rider_id: z.string(),
      round: z.number(),
      distance_km: z.number(),
      reason: z.record(z.string(), z.unknown()),
      outcome: z.enum(OFFER_STATUSES),
      seconds_to_answer: z.number().nullable(),
    }),
  ),
  summary: z.string(),
});

/** Registered under /api. */
export const insightRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/ops/invariants',
    {
      schema: {
        tags: ['ops'],
        summary: 'Proves the dispatch, capacity, payment and idempotency guarantees from the database',
        security: [],
        response: { 200: Invariants },
      },
    },
    async () => getInvariants(),
  );

  app.get(
    '/ops/dispatch-stats',
    {
      schema: {
        tags: ['ops'],
        summary: 'How fast orders that became READY in the window were offered and assigned',
        security: [],
        querystring: z.object({
          minutes: z.coerce.number().int().min(1).max(1440).default(15).describe('Rounded up to 1, 5, 15, 60, 360 or 1440'),
        }),
        response: { 200: DispatchStats, ...errorResponses(400) },
      },
    },
    async (req) => getDispatchStats(STATS_WINDOWS.find((w) => w >= req.query.minutes)!),
  );

  app.get(
    '/orders/:id/dispatch',
    {
      schema: {
        tags: ['orders'],
        summary: 'Why this order went to this rider',
        params: z.object({ id: z.uuid() }),
        response: { 200: Explanation, ...errorResponses(400, 401, 403, 404) },
      },
      preValidation: requireRole(),
    },
    async (req) => {
      const actor = actorOf(req);
      return explainDispatch(await getOrderFor(req.params.id, actor), actor);
    },
  );
};

/** Registered at the root: GET /metrics. */
export const metricsRoute: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/metrics',
    { schema: { tags: ['ops'], summary: 'Prometheus metrics', security: [] } },
    async (_req, reply) => reply.type('text/plain; version=0.0.4; charset=utf-8').send(await renderMetrics()),
  );
};
