import jwt from '@fastify/jwt';
import type { FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { config } from '../config.ts';
import type { Role } from '../db/schema.ts';
import { forbidden, unauthorized } from '../lib/errors.ts';

export type Actor = { id: string; role: Role };

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: { sub: string; role: Role };
    user: { sub: string; role: Role };
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set when the request carries a valid token, whether or not the route needs one. */
    actor: Actor | null;
  }
  interface FastifyInstance {
    signToken(actor: Actor): string;
  }
  interface FastifyContextConfig {
    /** EventSource cannot send headers, so SSE routes may take ?token= instead. */
    allowQueryToken?: boolean;
  }
}

export const authPlugin = fp(async (app) => {
  await app.register(jwt, { secret: config.JWT_SECRET, sign: { expiresIn: config.JWT_EXPIRES_IN } });

  app.decorateRequest('actor', null);
  app.decorate('signToken', (actor: Actor) => app.jwt.sign({ sub: actor.id, role: actor.role }));

  // Verified once here, so rate limiting can key on the actor as well.
  app.addHook('onRequest', async (req) => {
    const header = req.headers.authorization;
    let token = header?.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : undefined;
    if (!token && req.routeOptions.config.allowQueryToken) {
      token = (req.query as { token?: string }).token;
    }
    if (!token) return;
    try {
      const claims = app.jwt.verify<{ sub: string; role: Role }>(token);
      req.actor = { id: claims.sub, role: claims.role };
    } catch {
      req.actor = null;
    }
  });
});

/** Route guard: `preValidation: requireRole('customer', 'admin')`. No roles means any signed-in user. */
export function requireRole(...roles: Role[]) {
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    if (!req.actor) throw unauthorized();
    if (roles.length > 0 && !roles.includes(req.actor.role)) {
      throw forbidden(`Requires role: ${roles.join(' or ')}`);
    }
  };
}

/** Use inside handlers behind requireRole. */
export function actorOf(req: FastifyRequest): Actor {
  if (!req.actor) throw unauthorized();
  return req.actor;
}
