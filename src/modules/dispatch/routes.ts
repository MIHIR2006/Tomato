import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db } from '../../db/client.ts';
import { offers, orders } from '../../db/schema.ts';
import { errorResponses, forbidden } from '../../lib/errors.ts';
import { actorOf, requireRole } from '../../plugins/auth.ts';
import { OrderJson, orderJson } from '../orders/json.ts';
import { acceptOffer, rejectOffer } from './engine.ts';

const RiderParams = z.object({ id: z.uuid() });
const OfferParams = z.object({ id: z.uuid(), offerId: z.uuid() });
const PointJson = z.object({ lat: z.number(), lng: z.number() });

const OfferJson = z.object({
  offer_id: z.string(),
  order_id: z.string(),
  expires_at: z.string(),
  distance_km: z.number(),
  pickup: PointJson,
  dropoff: PointJson.extend({ address: z.null().describe('Only returned once the offer is accepted') }),
  batched_with: z.string().nullable().describe('Order this rider already holds that fits on the same route'),
});

function requireSelf(req: FastifyRequest, riderId: string): void {
  if (actorOf(req).id !== riderId) throw forbidden('You may only act for yourself');
}

export const offerRoutes: FastifyPluginAsyncZod = async (app) => {
  const preValidation = requireRole('rider');

  app.get(
    '/riders/:id/offers',
    {
      preValidation,
      schema: {
        tags: ['dispatch'],
        summary: 'Open offers of this rider: pending and not expired',
        params: RiderParams,
        response: { 200: z.object({ offers: z.array(OfferJson) }), ...errorResponses(400, 401, 403) },
      },
    },
    async (req) => {
      requireSelf(req, req.params.id);
      const rows = await db
        .select({ offer: offers, order: orders })
        .from(offers)
        .innerJoin(orders, eq(orders.id, offers.orderId))
        .where(and(eq(offers.riderId, req.params.id), eq(offers.status, 'PENDING'), sql`${offers.expiresAt} > now()`))
        .orderBy(asc(offers.createdAt));
      return {
        offers: rows.map(({ offer, order }) => ({
          offer_id: offer.id,
          order_id: offer.orderId,
          expires_at: offer.expiresAt.toISOString(),
          distance_km: offer.distanceKm,
          pickup: { lat: order.pickupLat, lng: order.pickupLng },
          dropoff: { lat: order.dropLat, lng: order.dropLng, address: null },
          batched_with: (offer.reason.batched_with as string | null | undefined) ?? null,
        })),
      };
    },
  );

  app.post(
    '/riders/:id/offers/:offerId/accept',
    {
      preValidation,
      schema: {
        tags: ['dispatch'],
        summary: 'Accept an offer before it expires',
        description:
          'Exactly one accept can win. 409 codes: OFFER_EXPIRED, OFFER_ALREADY_ACCEPTED, OFFER_NOT_AVAILABLE, ORDER_NOT_AVAILABLE.',
        params: OfferParams,
        response: {
          200: z.object({ offer_id: z.string(), order_id: z.string(), status: z.literal('ACCEPTED'), order: OrderJson }),
          ...errorResponses(400, 401, 403, 404, 409),
        },
      },
    },
    async (req) => {
      requireSelf(req, req.params.id);
      const { offer, order } = await acceptOffer(req.params.id, req.params.offerId);
      return { offer_id: offer.id, order_id: order.id, status: 'ACCEPTED' as const, order: orderJson(order) };
    },
  );

  app.post(
    '/riders/:id/offers/:offerId/reject',
    {
      preValidation,
      schema: {
        tags: ['dispatch'],
        summary: 'Decline an offer; it goes to the next rider at once',
        params: OfferParams,
        response: {
          200: z.object({ offer_id: z.string(), order_id: z.string(), status: z.literal('REJECTED') }),
          ...errorResponses(400, 401, 403, 404, 409),
        },
      },
    },
    async (req) => {
      requireSelf(req, req.params.id);
      const offer = await rejectOffer(req.params.id, req.params.offerId);
      return { offer_id: offer.id, order_id: offer.orderId, status: 'REJECTED' as const };
    },
  );

  app.get(
    '/riders/:id/orders',
    {
      preValidation,
      schema: {
        tags: ['dispatch'],
        summary: 'Orders this rider is carrying or on the way to collect',
        params: RiderParams,
        response: { 200: z.object({ orders: z.array(OrderJson) }), ...errorResponses(400, 401, 403) },
      },
    },
    async (req) => {
      requireSelf(req, req.params.id);
      const rows = await db
        .select()
        .from(orders)
        .where(and(eq(orders.riderId, req.params.id), inArray(orders.status, ['READY', 'PICKED_UP'])))
        .orderBy(asc(orders.assignedAt));
      return { orders: rows.map(orderJson) };
    },
  );
};
