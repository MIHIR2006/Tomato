import type { ServerResponse } from 'node:http';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import { ORDER_STATUSES, type OrderRow, type OrderStatus } from '../../db/schema.ts';
import { orderChannel, riderChannel } from '../../lib/events.ts';
import type { Point } from '../../lib/geo.ts';
import { getOrder } from '../orders/service.ts';
import { getRiderLocation, isOnline } from '../riders/location.ts';
import { computeEta } from './eta.ts';
import { subscribe, type HubMessage } from './hub.ts';

const ETA_EVERY_MS = 10_000;
const HEARTBEAT_EVERY_MS = 15_000;
/** A client that has not read anything for this long is gone. */
const STALLED_AFTER_MS = 60_000;

/** Every message carries the full state, so a client can render from any single one. */
export const TrackMessage = z.object({
  type: z.enum(['snapshot', 'status', 'location', 'eta']),
  order_id: z.string(),
  status: z.enum(ORDER_STATUSES),
  rider: z
    .object({
      id: z.string(),
      lat: z.number().nullable(),
      lng: z.number().nullable(),
      online: z.boolean(),
      seen_at: z.string().nullable(),
    })
    .nullable(),
  rider_location: z.object({ lat: z.number(), lng: z.number() }).nullable(),
  eta_seconds: z.number().nullable(),
  eta_minutes: z.number().nullable(),
  eta_at: z.string().nullable(),
  at: z.string(),
});
export type TrackMessage = z.infer<typeof TrackMessage>;

const PROGRESS: Record<OrderStatus, number> = { PLACED: 0, ACCEPTED: 1, READY: 2, PICKED_UP: 3, DELIVERED: 4, CANCELLED: 4 };
export const isFinal = (status: OrderStatus) => status === 'DELIVERED' || status === 'CANCELLED';

type Position = Point & { seenAtMs: number };

/**
 * Streams one order to one client until the order is final or the client leaves.
 * `raw` must be hijacked, with the SSE headers already sent.
 *
 * Everything that touches the state runs as a job on one queue, in arrival order,
 * so a ping that arrives while the order is being re-read cannot overtake it.
 */
export function streamOrder(raw: ServerResponse, initial: OrderRow, log: FastifyBaseLogger): void {
  let order = initial;
  let riderId: string | null = null;
  let position: Position | null = null;
  let releaseOrder: (() => Promise<void>) | null = null;
  let releaseRider: (() => Promise<void>) | null = null;

  let closed = false;
  let jobs: Promise<void> = Promise.resolve();
  let sequence = 0;
  let stalledSince: number | null = null;
  let skipped = false;
  let refreshQueued = false;

  const enqueue = (job: () => Promise<void> | void) => {
    jobs = jobs
      .then(() => (closed ? undefined : job()))
      .catch((err: unknown) => {
        // The client reconnects and gets a fresh snapshot.
        log.error({ err, order_id: order.id }, 'tracking stream failed');
        raw.end();
        close();
      });
  };

  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(etaTimer);
    clearInterval(heartbeatTimer);
    void releaseOrder?.();
    void releaseRider?.();
  };

  const write = (chunk: string) => {
    if (raw.write(chunk) || stalledSince !== null) return;
    stalledSince = Date.now();
    raw.once('drain', () => {
      stalledSince = null;
      if (skipped) enqueue(() => send('location'));
    });
  };

  const send = (type: TrackMessage['type']) => {
    // A slow client loses intermediate positions, never a status, and memory stays bounded.
    if (stalledSince !== null && (type === 'location' || type === 'eta')) {
      skipped = true;
      return;
    }
    skipped = false;
    const now = new Date();
    const eta = computeEta(order, position, now);
    const message: TrackMessage = {
      type,
      order_id: order.id,
      status: order.status,
      rider: riderId
        ? {
            id: riderId,
            lat: position?.lat ?? null,
            lng: position?.lng ?? null,
            online: position !== null && isOnline(position.seenAtMs, now.getTime()),
            seen_at: position ? new Date(position.seenAtMs).toISOString() : null,
          }
        : null,
      rider_location: position ? { lat: position.lat, lng: position.lng } : null,
      eta_seconds: eta?.eta_seconds ?? null,
      eta_minutes: eta?.eta_minutes ?? null,
      eta_at: eta?.eta_at ?? null,
      at: now.toISOString(),
    };
    // The status in the id tells a reconnecting EventSource that saw the end apart from one that did not.
    write(`id: ${++sequence}-${order.status}\ndata: ${JSON.stringify(message)}\n\n`);
    if (isFinal(order.status)) {
      raw.end();
      // A client that stopped reading would keep the socket open for good.
      setTimeout(() => raw.destroy(), STALLED_AFTER_MS).unref();
      close();
    }
  };

  const readPosition = async (id: string) => {
    const location = await getRiderLocation(id);
    if (!location) return;
    const seenAtMs = Date.parse(location.seen_at);
    if (!position || seenAtMs >= position.seenAtMs) position = { lat: location.lat, lng: location.lng, seenAtMs };
  };

  /** Subscribes to the new rider before reading their position, so no ping falls in between. */
  const followRider = async (id: string | null) => {
    if (id === riderId) return;
    const releasePrevious = releaseRider;
    releaseRider = null;
    riderId = id;
    position = null;
    void releasePrevious?.();
    if (!id) return;
    const release = await subscribe(riderChannel(id), onMessage);
    if (closed) return void release();
    releaseRider = release;
    await readPosition(id);
  };

  const applyOrder = async (next: OrderRow) => {
    order = next;
    if (!isFinal(next.status)) await followRider(next.riderId);
  };

  const onMessage = (m: HubMessage) => {
    if (m.kind === 'rider') {
      enqueue(() => {
        const seenAtMs = Date.parse(m.at);
        if (m.rider_id !== riderId || (position && seenAtMs < position.seenAtMs)) return;
        position = { lat: m.lat, lng: m.lng, seenAtMs };
        send('location');
      });
      return;
    }
    enqueue(async () => {
      // Published before the state this client already has.
      if (PROGRESS[m.status] < PROGRESS[order.status]) return;
      const fresh = await getOrder(order.id).catch(() => null);
      // The message decides the status: the row may already be a step further, and
      // the client should still see every step. A rider is never unassigned.
      await applyOrder({ ...(fresh ?? order), status: m.status, riderId: m.rider_id ?? order.riderId });
      if (!closed) send('status');
    });
  };

  /** Pub/sub may drop a message, so every tick also compares with the database. */
  const refresh = async () => {
    refreshQueued = false;
    const before = order;
    try {
      const fresh = await getOrder(order.id);
      if (fresh && PROGRESS[fresh.status] >= PROGRESS[order.status]) await applyOrder(fresh);
      if (riderId && !isFinal(order.status)) await readPosition(riderId);
    } catch (err) {
      log.warn({ err, order_id: order.id }, 'tracking refresh failed, sending the last known state');
    }
    if (closed) return;
    send(order.status !== before.status || order.riderId !== before.riderId ? 'status' : 'eta');
  };

  const etaTimer = setInterval(() => {
    if (refreshQueued) return;
    refreshQueued = true;
    enqueue(refresh);
  }, ETA_EVERY_MS);

  const heartbeatTimer = setInterval(() => {
    if (stalledSince === null) write(': keep-alive\n\n');
    else if (Date.now() - stalledSince > STALLED_AFTER_MS) raw.destroy();
  }, HEARTBEAT_EVERY_MS);

  raw.on('close', close);
  raw.on('error', close);
  if (raw.destroyed) return close();

  enqueue(async () => {
    // Subscribe first, then read: a change in between arrives as a message instead of being lost.
    const release = await subscribe(orderChannel(order.id), onMessage);
    if (closed) return void release();
    releaseOrder = release;
    const fresh = (await getOrder(order.id)) ?? order;
    if (isFinal(fresh.status)) {
      // Whoever opens a finished order must not see where its rider is now.
      order = fresh;
      riderId = fresh.riderId;
    } else {
      await applyOrder(fresh);
    }
    if (!closed) send('snapshot');
  });
}
