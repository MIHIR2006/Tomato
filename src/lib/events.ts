import type { OrderStatus } from '../db/schema.ts';
import { redis } from '../redis.ts';
import type { Point } from './geo.ts';

/** Published on order:{id} AFTER the transaction that changed the order commits. */
export type OrderChangedMessage = {
  kind: 'order';
  order_id: string;
  status: OrderStatus;
  rider_id: string | null;
  at: string;
};

/** Published on rider:{id} for every accepted ping. */
export type RiderMovedMessage = { kind: 'rider'; rider_id: string; at: string } & Point;

/** Published when a rider appears in the search index: first ping, or back after silence. */
export type RiderOnlineMessage = { kind: 'rider-online'; rider_id: string } & Point;
export const RIDERS_ONLINE_CHANNEL = 'riders:online';

export const orderChannel = (orderId: string) => `order:${orderId}`;
export const riderChannel = (riderId: string) => `rider:${riderId}`;

export async function publishOrderChanged(order: { id: string; status: OrderStatus; riderId: string | null }): Promise<void> {
  const msg: OrderChangedMessage = {
    kind: 'order',
    order_id: order.id,
    status: order.status,
    rider_id: order.riderId,
    at: new Date().toISOString(),
  };
  // Tracking is best effort: a Redis blip must not fail a committed order change.
  await redis.publish(orderChannel(order.id), JSON.stringify(msg)).catch((err: Error) => {
    console.error('publishOrderChanged failed', err.message);
  });
}
