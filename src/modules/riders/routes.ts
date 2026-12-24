import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { config } from '../../config.ts';
import { errorResponses, forbidden, notFound } from '../../lib/errors.ts';
import { PointFields, PointInput } from '../../lib/geo.ts';
import { actorOf, requireRole } from '../../plugins/auth.ts';
import { findNearbyRiders, getRiderLocation, recordLocation } from './location.ts';

const RiderParams = z.object({ id: z.uuid() });

const LocationJson = z.object({
  rider_id: z.string(),
  lat: z.number(),
  lng: z.number(),
  seen_at: z.string(),
  online: z.boolean(),
});

const NearbyJson = z.object({
  riders: z.array(z.object({ rider_id: z.string(), lat: z.number(), lng: z.number(), distance_km: z.number() })),
});

export const riderRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/riders/:id/location',
    {
      schema: {
        tags: ['riders'],
        summary: 'Send a location ping',
        description:
          'Send one every 5 seconds. The first ping brings the rider online; a rider silent for 60 seconds is offline and gets no offers. `latitude`, `longitude` and `lon` are accepted too.',
        params: RiderParams,
        body: PointInput,
        response: { 200: LocationJson, ...errorResponses(400, 401, 403) },
      },
      preValidation: requireRole('rider'),
    },
    async (req) => {
      if (actorOf(req).id !== req.params.id) throw forbidden('A rider can only send their own location');
      return recordLocation(req.params.id, req.body);
    },
  );

  app.get(
    '/riders/:id/location',
    {
      schema: {
        tags: ['riders'],
        summary: 'Last known position of a rider, and whether they are online',
        params: RiderParams,
        response: { 200: LocationJson, ...errorResponses(400, 401, 403, 404) },
      },
      preValidation: requireRole('rider', 'admin'),
    },
    async (req) => {
      const actor = actorOf(req);
      if (actor.role === 'rider' && actor.id !== req.params.id) throw forbidden('A rider can only read their own location');
      const location = await getRiderLocation(req.params.id);
      if (!location) throw notFound('Rider location');
      return location;
    },
  );

  app.get(
    '/riders/nearby',
    {
      schema: {
        tags: ['riders'],
        summary: 'Online riders around a point, nearest first',
        querystring: z.object({
          lat: z.coerce.number().pipe(PointFields.lat),
          lng: z.coerce.number().pipe(PointFields.lng),
          radius_km: z.coerce.number().positive().max(50).default(config.DISPATCH_RADIUS_KM),
          limit: z.coerce.number().int().min(1).max(200).default(20),
        }),
        response: { 200: NearbyJson, ...errorResponses(400, 401, 403) },
      },
      // Exact positions of people: not for restaurants, which anyone can register.
      preValidation: requireRole('admin'),
    },
    async (req) => {
      const { lat, lng, radius_km, limit } = req.query;
      return { riders: await findNearbyRiders({ lat, lng }, radius_km, limit) };
    },
  );
};
