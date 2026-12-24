import type { FastifyRequest } from 'fastify';

/**
 * Railway's edge sets X-Real-IP itself. The left-most X-Forwarded-For entry, which
 * is what req.ip returns behind a proxy, can be supplied by the client.
 */
export function clientIp(req: FastifyRequest): string {
  const real = req.headers['x-real-ip'];
  return (Array.isArray(real) ? real[0] : real) || req.ip;
}
