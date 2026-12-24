import type { Redis } from 'ioredis';
import type { OrderChangedMessage, RiderMovedMessage } from '../../lib/events.ts';
import { createRedis } from '../../redis.ts';

export type HubMessage = OrderChangedMessage | RiderMovedMessage;

type Listener = { onMessage: (m: HubMessage) => void };
type Channel = { listeners: Set<Listener>; ready: Promise<unknown> };

const channels = new Map<string, Channel>();
let subscriber: Redis | null = null;

/** A connection that subscribes can do nothing else, so it is separate from the shared client. */
function getSubscriber(): Redis {
  if (subscriber) return subscriber;
  subscriber = createRedis(); // resubscribes to its channels by itself after a reconnect
  subscriber.on('message', (name: string, raw: string) => {
    const channel = channels.get(name);
    if (!channel) return;
    let message: HubMessage;
    try {
      message = JSON.parse(raw) as HubMessage;
    } catch {
      console.error(`hub: message on ${name} is not JSON`);
      return;
    }
    for (const listener of [...channel.listeners]) {
      try {
        listener.onMessage(message);
      } catch (err) {
        console.error('hub: listener failed', (err as Error).message);
      }
    }
  });
  return subscriber;
}

/**
 * One shared Redis subscriber per process, reference counted per channel: a
 * thousand viewers of one rider cost one Redis subscription. Resolves once Redis
 * has confirmed, so whatever is published afterwards reaches the listener.
 * The returned release function may be called more than once.
 *
 * SUBSCRIBE and UNSUBSCRIBE are sent in the same tick as the map changes and
 * travel over one connection, so a release racing a new subscribe stays correct.
 */
export async function subscribe(channel: string, onMessage: (m: HubMessage) => void): Promise<() => Promise<void>> {
  const redis = getSubscriber();
  const existing = channels.get(channel);
  const entry: Channel = existing ?? { listeners: new Set(), ready: redis.subscribe(channel) };
  if (!existing) channels.set(channel, entry);

  const listener: Listener = { onMessage };
  entry.listeners.add(listener);

  const release = async () => {
    if (!entry.listeners.delete(listener) || entry.listeners.size > 0) return;
    if (channels.get(channel) !== entry) return;
    channels.delete(channel);
    await redis.unsubscribe(channel).catch(() => {}); // a closed connection has no subscriptions left
  };

  try {
    await entry.ready;
  } catch (err) {
    await release();
    throw err;
  }
  return release;
}

export async function closeHub(): Promise<void> {
  const redis = subscriber;
  subscriber = null;
  channels.clear();
  await redis?.quit().catch(() => {});
}
