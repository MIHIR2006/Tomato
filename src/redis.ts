import { Redis } from 'ioredis';
import { config } from './config.ts';

/**
 * family 0 lets DNS return IPv6 as well as IPv4 (Railway's private network is IPv6).
 * maxRetriesPerRequest null is what BullMQ requires on blocking connections.
 */
export function createRedis(options: { commandTimeout?: number } = {}): Redis {
  const client = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null, family: 0, ...options });
  client.on('error', (err: Error) => console.error('redis error', err.message));
  return client;
}

/**
 * For request handling. Commands fail after a second instead of waiting for a reconnect,
 * so with Redis down orders and payments still work. Not for blocking or subscribed use.
 */
export const redis = createRedis({ commandTimeout: 1_000 });
