import { Redis } from 'ioredis';
import { config } from './config.ts';

/**
 * family 0 lets DNS return IPv6 as well as IPv4 (Railway's private network is IPv6).
 * maxRetriesPerRequest null is what BullMQ requires on blocking connections.
 */
export function createRedis(): Redis {
  const client = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null, family: 0 });
  client.on('error', (err: Error) => console.error('redis error', err.message));
  return client;
}

export const redis = createRedis();
