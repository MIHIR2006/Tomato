import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { db, type DbOrTx, type Tx } from '../../db/client.ts';
import {
  offers,
  orderEvents,
  orders,
  users,
  type OrderEventRow,
  type OrderRow,
  type OrderStatus,
} from '../../db/schema.ts';
import { AppError, badRequest, conflict, forbidden, notFound, unauthorized } from '../../lib/errors.ts';
import { publishOrderChanged } from '../../lib/events.ts';
import type { Actor } from '../../plugins/auth.ts';
import { releaseOccupiedSlot, releaseReservedSlot } from '../dispatch/capacity.ts';
import { enqueueDispatch } from '../dispatch/queue.ts';
import { computeEta } from '../tracking/eta.ts';
import { toCents, type CreateOrderBody, type ListOrdersQuery } from './input.ts';
import { checkTransition, isParty, type OrderActor } from './machine.ts';

const PROMISE_SLACK_MS = 10 * 60_000;

/**
 * now() is when the transaction began, which can be before an earlier transition
 * that this one had to wait for. The wall clock, read under the row lock, keeps
 * an order's timestamps in the order things happened.
 */
const lockedNow = sql`clock_timestamp()`;

const REACHED_AT = {
  ACCEPTED: 'acceptedAt',
  READY: 'readyAt',
  PICKED_UP: 'pickedUpAt',
  DELIVERED: 'deliveredAt',
  CANCELLED: 'cancelledAt',
} as const;

// ---------------------------------------------------------------- reading

export async function getOrder(orderId: string): Promise<OrderRow | null> {
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
  return order ?? null;
}

/** 404 when missing, 403 when the actor is not a party to the order (admin always passes). */
export async function getOrderFor(orderId: string, actor: Actor): Promise<OrderRow> {
  const order = await getOrder(orderId);
  if (!order) throw notFound('Order');
  if (!isParty(order, actor)) throw forbidden('You are not a party to this order');
  return order;
}

export async function getOrderEvents(orderId: string): Promise<OrderEventRow[]> {
  return db.select().from(orderEvents).where(eq(orderEvents.orderId, orderId)).orderBy(orderEvents.id);
}

/** The caller's own orders, newest first. Admin sees everyone's. */
export async function listOrders(actor: Actor, { status, limit }: ListOrdersQuery): Promise<OrderRow[]> {
  const mine = {
    admin: undefined,
    customer: eq(orders.customerId, actor.id),
    restaurant: eq(orders.restaurantId, actor.id),
    rider: eq(orders.riderId, actor.id),
  }[actor.role];
  return db
    .select()
    .from(orders)
    .where(and(mine, status && eq(orders.status, status)))
    .orderBy(desc(orders.createdAt), desc(orders.id))
    .limit(limit);
}

// --------------------------------------------------------------- creating

function hashRequest({ restaurant_id, items, dropoff, delivery_address }: CreateOrderBody): string {
  const canonical = [
    restaurant_id,
    items.map((i) => [i.name, i.quantity, toCents(i.price)]),
    dropoff ? [dropoff.lat, dropoff.lng] : null,
    dropoff?.address ?? delivery_address ?? null,
  ];
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

async function findByKey(on: DbOrTx, customerId: string, key: string): Promise<OrderRow | undefined> {
  const [order] = await on
    .select()
    .from(orders)
    .where(and(eq(orders.customerId, customerId), eq(orders.idempotencyKey, key)));
  return order;
}

/** One order per (customer, key), however many requests race: the unique index decides. */
export async function createOrder(
  customerId: string,
  idempotencyKey: string,
  body: CreateOrderBody,
): Promise<{ order: OrderRow; replayed: boolean }> {
  const requestHash = hashRequest(body);
  const replay = (order: OrderRow) => {
    if (order.requestHash !== requestHash) {
      throw conflict('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body');
    }
    return { order, replayed: true };
  };

  const earlier = await findByKey(db, customerId, idempotencyKey);
  if (earlier) return replay(earlier);

  const people = await db
    .select({ id: users.id, role: users.role, lat: users.lat, lng: users.lng })
    .from(users)
    .where(inArray(users.id, [customerId, body.restaurant_id]));
  const customer = people.find((p) => p.id === customerId);
  const restaurant = people.find((p) => p.id === body.restaurant_id && p.role === 'restaurant');
  if (!customer) throw unauthorized('This account no longer exists');
  if (!restaurant) throw notFound('Restaurant');
  if (restaurant.lat === null || restaurant.lng === null) {
    throw conflict('RESTAURANT_HAS_NO_LOCATION', 'This restaurant has no pickup location');
  }
  const pickup = { pickupLat: restaurant.lat, pickupLng: restaurant.lng };
  const { lat: dropLat, lng: dropLng } = body.dropoff ?? customer;
  if (dropLat === null || dropLng === null) {
    throw badRequest('DROPOFF_REQUIRED', 'Send a dropoff with lat and lng: this customer has no saved location');
  }

  return db.transaction(async (tx) => {
    const [created] = await tx
      .insert(orders)
      .values({
        customerId,
        restaurantId: restaurant.id,
        items: body.items,
        total: body.items.reduce((cents, i) => cents + toCents(i.price) * i.quantity, 0) / 100,
        ...pickup,
        dropLat,
        dropLng,
        dropAddress: body.dropoff?.address ?? body.delivery_address,
        idempotencyKey,
        requestHash,
      })
      .onConflictDoNothing({ target: [orders.customerId, orders.idempotencyKey] })
      .returning();
    if (!created) {
      // The insert waited for the winner to commit, so its row is visible to this statement.
      return replay((await findByKey(tx, customerId, idempotencyKey))!);
    }
    await tx.insert(orderEvents).values({
      orderId: created.id,
      type: 'STATUS_CHANGED',
      toStatus: 'PLACED',
      actorRole: 'customer',
      actorId: customerId,
    });
    return { order: created, replayed: false };
  });
}

// ----------------------------------------------------------- transitions

async function lockOrder(tx: Tx, orderId: string): Promise<OrderRow> {
  const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update');
  if (!order) throw notFound('Order');
  return order;
}

async function updateOrder(tx: Tx, orderId: string, set: Parameters<ReturnType<Tx['update']>['set']>[0]) {
  const [order] = await tx
    .update(orders)
    .set({ ...set, updatedAt: lockedNow })
    .where(eq(orders.id, orderId))
    .returning();
  return order!;
}

function promisedAt(order: OrderRow): Date {
  const now = new Date();
  const eta = computeEta({ ...order, status: 'ACCEPTED', acceptedAt: now }, null, now);
  return new Date(now.getTime() + (eta?.eta_seconds ?? 0) * 1000 + PROMISE_SLACK_MS);
}

/** Writes a move that checkTransition has allowed. The caller holds the order lock. */
async function moveOrder(tx: Tx, order: OrderRow, to: keyof typeof REACHED_AT, actor: OrderActor, reason?: string) {
  const moved = await updateOrder(tx, order.id, {
    status: to,
    [REACHED_AT[to]]: lockedNow,
    // Only a READY order without a rider waits for dispatch.
    nextDispatchAt: to === 'READY' ? sql`now()` : null,
    ...(to === 'ACCEPTED' && { paymentStatus: 'PAID', promisedAt: promisedAt(order) }),
    ...(to === 'ACCEPTED' && actor.role === 'restaurant' && { restaurantAckAt: lockedNow }),
    ...(to === 'CANCELLED' && { cancelReason: reason ?? null }),
    ...(to === 'CANCELLED' && order.paymentStatus === 'PAID' && { paymentStatus: 'REFUND_PENDING' }),
  });
  await tx.insert(orderEvents).values({
    orderId: order.id,
    type: 'STATUS_CHANGED',
    fromStatus: order.status,
    toStatus: to,
    actorRole: actor.role,
    actorId: actor.id,
    data: reason ? { reason } : {},
    at: lockedNow,
  });

  // Rider counters last, after the order and the offer: see capacity.ts.
  if (to === 'CANCELLED') {
    const [offer] = await tx
      .update(offers)
      .set({ status: 'CANCELLED', respondedAt: lockedNow })
      .where(and(eq(offers.orderId, order.id), eq(offers.status, 'PENDING')))
      .returning({ riderId: offers.riderId });
    if (offer) await releaseReservedSlot(tx, offer.riderId);
  }
  if ((to === 'CANCELLED' || to === 'DELIVERED') && order.riderId) await releaseOccupiedSlot(tx, order.riderId);
  return moved;
}

/** Sets restaurant_ack_at once; repeating it changes nothing. */
async function acknowledge(tx: Tx, order: OrderRow, actor: Actor): Promise<OrderRow> {
  if (order.restaurantAckAt) return order;
  const acknowledged = await updateOrder(tx, order.id, { restaurantAckAt: lockedNow });
  await tx.insert(orderEvents).values({
    orderId: order.id,
    type: 'RESTAURANT_ACKNOWLEDGED',
    actorRole: actor.role,
    actorId: actor.id,
    at: lockedNow,
  });
  return acknowledged;
}

/** The only way an order changes status. Runs its own transaction, publishes and enqueues after commit. */
export async function transitionOrder(
  orderId: string,
  to: OrderStatus,
  actor: Actor,
  opts: { reason?: string } = {},
): Promise<OrderRow> {
  const { order, moved } = await db.transaction(async (tx) => {
    const current = await lockOrder(tx, orderId);
    if (checkTransition(current, to, actor) === 'acknowledge') {
      return { order: await acknowledge(tx, current, actor), moved: false };
    }
    // PLACED is nobody's target in the table, so checkTransition has already refused it.
    const target = to as Exclude<OrderStatus, 'PLACED'>;
    return { order: await moveOrder(tx, current, target, actor, opts.reason), moved: true };
  });

  if (moved) {
    // Not awaited: the change is committed, and an unreachable Redis would otherwise hold up the response.
    void publishOrderChanged(order);
    if (to === 'READY') {
      enqueueDispatch(order.id).catch((err: Error) => console.error('enqueueDispatch failed', err.message));
    }
  }
  return order;
}

/**
 * Called by payments inside its transaction. Locks the order, checks the amount,
 * sets PAID and moves PLACED to ACCEPTED. Caller publishes after commit when changed.
 * Paying a cancelled order marks it REFUND_PENDING, which also counts as changed.
 */
export async function applyPayment(
  tx: Tx,
  input: { orderId: string; amount: number; eventId: string },
): Promise<{ order: OrderRow; changed: boolean }> {
  const order = await lockOrder(tx, input.orderId);
  if (toCents(input.amount) !== toCents(order.total)) {
    throw new AppError(422, 'AMOUNT_MISMATCH', 'The amount paid is not the order total', {
      expected: order.total,
      received: input.amount,
    });
  }
  if (order.paymentStatus === 'PAID' || order.paymentStatus === 'REFUND_PENDING') return { order, changed: false };

  await tx.insert(orderEvents).values({
    orderId: order.id,
    type: 'PAYMENT_SUCCEEDED',
    data: { event_id: input.eventId, amount: input.amount },
    at: lockedNow,
  });
  if (order.status === 'CANCELLED') {
    return { order: await updateOrder(tx, order.id, { paymentStatus: 'REFUND_PENDING' }), changed: true };
  }
  const system = { id: null, role: 'system' } as const;
  checkTransition({ ...order, paymentStatus: 'PAID' }, 'ACCEPTED', system);
  return { order: await moveOrder(tx, order, 'ACCEPTED', system), changed: true };
}
