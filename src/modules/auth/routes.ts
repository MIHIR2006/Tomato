import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { clientIp } from '../../lib/client-ip.ts';
import { z } from 'zod';
import { config } from '../../config.ts';
import { ROLES, type UserRow } from '../../db/schema.ts';
import { errorResponses, unauthorized } from '../../lib/errors.ts';
import { PointFields } from '../../lib/geo.ts';
import { cleanText } from '../../lib/text.ts';
import { actorOf, requireRole } from '../../plugins/auth.ts';
import { authenticate, findUser, registerUser } from './service.ts';

const Email = z.string().trim().toLowerCase().pipe(z.email().max(254));

const RegisterBody = z
  .object({
    role: z.enum(['customer', 'restaurant', 'rider']),
    name: cleanText(100),
    email: Email,
    password: z.string().min(8).max(200),
    lat: PointFields.lat.optional(),
    lng: PointFields.lng.optional(),
    capacity: z.number().int().min(1).max(10).optional(),
  })
  .superRefine((body, ctx) => {
    for (const [field, other] of [['lat', 'lng'], ['lng', 'lat']] as const) {
      if (body[field] !== undefined) continue;
      if (body.role === 'restaurant' || body[other] !== undefined) {
        ctx.addIssue({ code: 'custom', path: [field], message: `${field} is required` });
      }
    }
  });

const UserJson = z.object({ id: z.uuid(), role: z.enum(ROLES), name: z.string(), email: z.string().nullable() });
const SessionJson = z.object({ token: z.string(), user: UserJson });

const userJson = (u: UserRow) => ({ id: u.id, role: u.role, name: u.name, email: u.email });

const credentialLimit = {
  rateLimit: {
    max: config.RATE_LIMIT_AUTH_MAX,
    timeWindow: '1 minute',
    keyGenerator: (req: FastifyRequest) => `ip:${clientIp(req)}`,
  },
};

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  const session = (u: UserRow) => ({ token: app.signToken({ id: u.id, role: u.role }), user: userJson(u) });

  app.post(
    '/auth/register',
    {
      config: credentialLimit,
      schema: {
        tags: ['auth'],
        summary: 'Register a customer, restaurant or rider',
        security: [],
        body: RegisterBody,
        response: { 201: SessionJson, ...errorResponses(400, 409, 429) },
      },
    },
    async (req, reply) => reply.status(201).send(session(await registerUser(req.body))),
  );

  app.post(
    '/auth/login',
    {
      config: credentialLimit,
      schema: {
        tags: ['auth'],
        summary: 'Sign in with email and password',
        security: [],
        body: z.object({ email: Email, password: z.string().min(1).max(200) }),
        response: { 200: SessionJson, ...errorResponses(400, 401, 429) },
      },
    },
    async (req) => session(await authenticate(req.body.email, req.body.password)),
  );

  app.get(
    '/auth/me',
    {
      preValidation: requireRole(),
      schema: {
        tags: ['auth'],
        summary: 'The signed-in user',
        response: { 200: UserJson, ...errorResponses(401) },
      },
    },
    async (req) => {
      const user = await findUser(actorOf(req).id);
      if (!user) throw unauthorized();
      return userJson(user);
    },
  );
};
