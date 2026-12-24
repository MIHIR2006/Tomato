import { Queue, type JobsOptions } from 'bullmq';
import type { Redis } from 'ioredis';
import { config } from '../../config.ts';
import { createRedis } from '../../redis.ts';

export const DISPATCH_QUEUE = 'dispatch';
export type DispatchJobs = { dispatch: { orderId: string; woken?: boolean }; 'offer-timeout': { offerId: string } };
export type DispatchJobName = keyof DispatchJobs;
export type DispatchJobData = DispatchJobs[DispatchJobName];

/** With Redis down a command waits for the reconnect; a request must not wait with it. */
const ENQUEUE_TIMEOUT_MS = 1_000;

let current: { queue: Queue<DispatchJobData, void, DispatchJobName>; connection: Redis } | null = null;

// Opened on first use, so importing this module does not open a connection.
function dispatchQueue() {
  if (!current) {
    const connection = createRedis();
    const queue = new Queue<DispatchJobData, void, DispatchJobName>(DISPATCH_QUEUE, {
      connection,
      defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
    });
    queue.on('error', (err) => console.error('dispatch queue error', err.message));
    current = { queue, connection };
  }
  return current.queue;
}

async function enqueue<N extends DispatchJobName>(name: N, data: DispatchJobs[N], opts?: JobsOptions): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const added = dispatchQueue().add(name, data, opts);
    added.catch(() => {}); // it may still fail after the timeout won the race
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timed out')), ENQUEUE_TIMEOUT_MS);
    });
    await Promise.race([added, timeout]);
  } catch (err) {
    console.error(`enqueue ${name} failed, the sweeper will recover it:`, (err as Error).message);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fire and forget after commit. Never throws: the sweeper picks up anything Redis loses.
 * No job id on purpose: an id would drop a request made while a job for the same order is
 * still running, and duplicates are harmless because dispatchOrder re-checks under a lock.
 */
export async function enqueueDispatch(orderId: string): Promise<void> {
  await enqueue('dispatch', { orderId });
}

/**
 * An extra try between two scheduled ones. These do have a job id: when many riders become
 * free at once they all wake the same orders, and one waiting job per order is enough.
 */
export async function enqueueWoken(orderId: string): Promise<void> {
  await enqueue('dispatch', { orderId, woken: true }, { jobId: `woken-${orderId}` });
}

export async function enqueueOfferTimeout(offerId: string): Promise<void> {
  await enqueue('offer-timeout', { offerId }, { delay: config.OFFER_TTL_MS });
}

export async function closeDispatchQueue(): Promise<void> {
  const open = current;
  current = null;
  if (!open) return;
  await open.queue.close();
  // BullMQ leaves a connection it was handed open.
  await open.connection.quit().catch(() => open.connection.disconnect());
}
