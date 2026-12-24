import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db } from '../../db/client.ts';
import { riders, users, type Role } from '../../db/schema.ts';
import { clientIp } from '../../lib/client-ip.ts';
import { errorResponses } from '../../lib/errors.ts';
import { offsetPoint, PointInput, type Point } from '../../lib/geo.ts';

const Count = z.number().int().min(0).max(1000).default(0);
const Actor = z.object({ id: z.uuid(), token: z.string() });

export const evalRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/eval/actors',
    {
      // Per IP: keyed by actor, every token handed out here would bring its own allowance.
      config: { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: (req: FastifyRequest) => `ip:${clientIp(req)}` } },
      schema: {
        tags: ['eval'],
        summary: 'Create test riders, restaurants and customers',
        security: [],
        body: z.object({
          riders: Count,
          restaurants: Count,
          customers: Count,
          near: PointInput.default({ lat: 12.9716, lng: 77.5946 }),
          rider_capacity: z.number().int().min(1).max(10).default(2),
        }),
        response: {
          201: z.object({
            riders: z.array(Actor.extend({ capacity: z.number().int() })),
            restaurants: z.array(Actor),
            customers: z.array(Actor),
          }),
          ...errorResponses(400, 429),
        },
      },
    },
    async (req, reply) => {
      const { near, rider_capacity: capacity } = req.body;
      const make = (role: Role, count: number, at: (i: number) => Point | null) =>
        Array.from({ length: count }, (_, i) => ({
          id: randomUUID(),
          role,
          name: `eval ${role} ${i + 1}`,
          ...at(i),
        }));

      // Riders have no location until their first ping.
      const newRiders = make('rider', req.body.riders, () => null);
      const newRestaurants = make('restaurant', req.body.restaurants, () => near);
      const newCustomers = make('customer', req.body.customers, () =>
        offsetPoint(near, 1 + Math.random() * 2, Math.random() * 360),
      );
      const rows = [...newRiders, ...newRestaurants, ...newCustomers];

      if (rows.length > 0) {
        await db.transaction(async (tx) => {
          await tx.insert(users).values(rows);
          if (newRiders.length > 0) await tx.insert(riders).values(newRiders.map(({ id }) => ({ id, capacity })));
        });
      }

      const actor = ({ id, role }: { id: string; role: Role }) => ({ id, token: app.signToken({ id, role }) });
      return reply.status(201).send({
        riders: newRiders.map((r) => ({ ...actor(r), capacity })),
        restaurants: newRestaurants.map(actor),
        customers: newCustomers.map(actor),
      });
    },
  );
};
