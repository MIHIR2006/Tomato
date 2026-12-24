import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ORDER_STATUSES, type OrderRow } from '../../db/schema.ts';
import { badRequest, errorResponses } from '../../lib/errors.ts';
import { actorOf, requireRole } from '../../plugins/auth.ts';
import { getRiderLocation } from '../riders/location.ts';
import { computeEta } from '../tracking/eta.ts';
import { ChangeStatusBody, CreateOrderBody, ListOrdersQuery } from './input.ts';
import { OrderJson, orderJson } from './json.ts';
import { createOrder, getOrderEvents, getOrderFor, listOrders, transitionOrder } from './service.ts';

const OrderParams = z.object({ id: z.uuid() });

const OrderDetailJson = OrderJson.extend({
  eta: z.object({ eta_seconds: z.number(), eta_minutes: z.number(), eta_at: z.string() }).nullable(),
  timeline: z.array(
    z.object({
      type: z.string(),
      from_status: z.enum(ORDER_STATUSES).nullable(),
      to_status: z.enum(ORDER_STATUSES).nullable(),
      actor_role: z.string(),
      at: z.string(),
    }),
  ),
});

/** Runs before body validation, so a missing key gets its own code and not VALIDATION_ERROR. */
async function requireIdempotencyKey(req: FastifyRequest): Promise<void> {
  const key = req.headers['idempotency-key'];
  if (typeof key !== 'string' || key.length < 1 || key.length > 200) {
    throw badRequest('IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header of 1 to 200 characters');
  }
}

async function currentEta(order: OrderRow, req: FastifyRequest) {
  const carried = order.riderId && (order.status === 'READY' || order.status === 'PICKED_UP');
  const rider = carried
    ? await getRiderLocation(order.riderId!).catch((err: unknown) => {
        // The order itself lives in Postgres; without Redis only the ETA gets less exact.
        req.log.warn({ err }, 'rider location unavailable');
        return null;
      })
    : null;
  return computeEta(order, rider);
}

export const orderRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/orders',
    {
      preValidation: [requireRole('customer'), requireIdempotencyKey],
      schema: {
        tags: ['orders'],
        summary: 'Place an order',
        description:
          'Repeating a request with the same Idempotency-Key returns the first order with 200 and ' +
          '`idempotent-replayed: true`. The total is computed on the server. An item without a price costs 100. ' +
          'Without a dropoff the saved location of the customer is used.\n\n' +
          'Accepted aliases: `restaurantId`; item `qty`, `unit_price`, and `item_id`, `id` or `menu_item_id` for `name`; ' +
          '`drop`, `delivery_location`, `delivery_address` or `location` for `dropoff`; `latitude`, `lon` and `longitude`. ' +
          'A `delivery_address` that is plain text becomes the address of the drop point.',
        headers: z.object({ 'idempotency-key': z.string().min(1).max(200) }),
        body: CreateOrderBody,
        response: {
          200: OrderJson.describe('Replay of an earlier request with the same key'),
          201: OrderJson.describe('Created'),
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    async (req, reply) => {
      const { order, replayed } = await createOrder(actorOf(req).id, req.headers['idempotency-key'], req.body);
      if (replayed) return reply.status(200).header('idempotent-replayed', 'true').send(orderJson(order));
      return reply.status(201).send(orderJson(order));
    },
  );

  app.get(
    '/orders',
    {
      preValidation: requireRole(),
      schema: {
        tags: ['orders'],
        summary: 'List your own orders, newest first (admin: all orders)',
        querystring: ListOrdersQuery,
        response: { 200: z.object({ orders: z.array(OrderJson) }), ...errorResponses(400, 401, 429) },
      },
    },
    async (req) => ({ orders: (await listOrders(actorOf(req), req.query)).map(orderJson) }),
  );

  app.get(
    '/orders/:id',
    {
      preValidation: requireRole(),
      schema: {
        tags: ['orders'],
        summary: 'Get an order with its ETA and timeline',
        params: OrderParams,
        response: { 200: OrderDetailJson, ...errorResponses(400, 401, 403, 404, 429) },
      },
    },
    async (req) => {
      const order = await getOrderFor(req.params.id, actorOf(req));
      const [events, eta] = await Promise.all([getOrderEvents(order.id), currentEta(order, req)]);
      return {
        ...orderJson(order),
        eta,
        timeline: events.map((e) => ({
          type: e.type,
          from_status: e.fromStatus,
          to_status: e.toStatus,
          actor_role: e.actorRole,
          at: e.at.toISOString(),
        })),
      };
    },
  );

  app.post(
    '/orders/:id/status',
    {
      preValidation: requireRole(),
      schema: {
        tags: ['orders'],
        summary: 'Move an order to its next status',
        description:
          'PLACED → ACCEPTED (automatic once payment succeeds) → READY (restaurant) → PICKED_UP → DELIVERED (assigned rider). ' +
          'CANCELLED: customer up to ACCEPTED, restaurant up to READY. Admin may make every legal move. ' +
          'A restaurant sending ACCEPTED for an ACCEPTED order acknowledges it. ' +
          'Any other move is 409 `ILLEGAL_TRANSITION` with `details: {from, to, allowed}`.',
        params: OrderParams,
        body: ChangeStatusBody,
        response: { 200: OrderJson, ...errorResponses(400, 401, 403, 404, 409, 429) },
      },
    },
    async (req) => {
      const { status, reason } = req.body;
      return orderJson(await transitionOrder(req.params.id, status, actorOf(req), { reason }));
    },
  );
};
