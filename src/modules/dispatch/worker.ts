import { Worker } from 'bullmq';
import { config } from '../../config.ts';
import { RIDERS_ONLINE_CHANNEL, type OrderChangedMessage, type RiderOnlineMessage } from '../../lib/events.ts';
import type { Point } from '../../lib/geo.ts';
import { createRedis } from '../../redis.ts';
import { getRiderLocation } from '../riders/location.ts';
import { claimWaitingOrders, dispatchOrder, expireDueOffers, expireOffer, ordersNear } from './engine.ts';
import { DISPATCH_QUEUE, enqueueWoken, type DispatchJobData, type DispatchJobName } from './queue.ts';

/** Waiting orders to try again at once around a rider who became available. */
const WAKE_ORDERS = 20;
/** Riders who become available together are handled together, each order once. */
const WAKE_DEBOUNCE_MS = 100;

function parseMessage<T extends object>(raw: string): Partial<T> {
  try {
    return (JSON.parse(raw) as Partial<T> | null) ?? {};
  } catch {
    return {};
  }
}

/** BullMQ worker plus the recovery sweeper. */
export async function startDispatchWorker(): Promise<{ close(): Promise<void> }> {
  const connection = createRedis();
  const worker = new Worker<DispatchJobData, void, DispatchJobName>(
    DISPATCH_QUEUE,
    async (job) => {
      if ('orderId' in job.data) await dispatchOrder(job.data.orderId, { woken: job.data.woken });
      else await expireOffer(job.data.offerId);
    },
    { connection, concurrency: config.DISPATCH_CONCURRENCY },
  );
  worker.on('error', (err) => console.error('dispatch worker error', err.message));
  worker.on('failed', (job, err) => console.error(`${job?.name} job failed, the sweeper will retry:`, err));

  let closing = false;
  const running = new Set<Promise<unknown>>();
  const run = (what: string, task: () => Promise<unknown>) => {
    const p = task().catch((err: unknown) => console.error(`${what} failed`, err));
    running.add(p);
    return p.finally(() => running.delete(p));
  };

  // Re-armed after each pass, so a slow pass never overlaps the next one.
  let sweepTimer: NodeJS.Timeout;
  const sweep = async () => {
    await Promise.all([run('expiring offers', expireDueOffers), run('claiming waiting orders', claimWaitingOrders)]);
    if (!closing) sweepTimer = setTimeout(sweep, config.DISPATCH_SWEEP_MS);
  };
  sweepTimer = setTimeout(sweep, config.DISPATCH_SWEEP_MS);

  // A rider who finishes an order or comes online can take one that is waiting nearby,
  // which need not sit out its retry delay. Losing such a message only costs that delay.
  let wakeTimer: NodeJS.Timeout | undefined;
  let available = new Map<string, Point | null>();
  const wakeOrders = async () => {
    const riders = available;
    available = new Map();
    const orderIds = new Set<string>();
    for (const [riderId, point] of riders) {
      const at = point ?? (await getRiderLocation(riderId));
      if (at) for (const id of await ordersNear(at, WAKE_ORDERS)) orderIds.add(id);
    }
    await Promise.all([...orderIds].map(enqueueWoken));
  };
  const riderAvailable = (riderId: string, at: Point | null) => {
    if (closing) return;
    available.set(riderId, at);
    wakeTimer ??= setTimeout(() => {
      wakeTimer = undefined;
      void run('waking waiting orders', wakeOrders);
    }, WAKE_DEBOUNCE_MS);
  };

  const subscriber = createRedis();
  subscriber.on('pmessage', (_pattern: string, _channel: string, raw: string) => {
    const { status, rider_id } = parseMessage<OrderChangedMessage>(raw);
    if (rider_id && (status === 'DELIVERED' || status === 'CANCELLED')) riderAvailable(rider_id, null);
  });
  subscriber.on('message', (_channel: string, raw: string) => {
    const { rider_id, lat, lng } = parseMessage<RiderOnlineMessage>(raw);
    if (rider_id && typeof lat === 'number' && typeof lng === 'number') riderAvailable(rider_id, { lat, lng });
  });
  await Promise.all([
    worker.waitUntilReady(),
    subscriber.psubscribe('order:*'),
    subscriber.subscribe(RIDERS_ONLINE_CHANNEL),
  ]);

  return {
    async close() {
      closing = true;
      clearTimeout(sweepTimer);
      clearTimeout(wakeTimer);
      await Promise.all([worker.close(), ...running]); // lets running jobs finish
      await Promise.allSettled([connection.quit(), subscriber.quit()]);
    },
  };
}
