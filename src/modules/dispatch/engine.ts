import { and, asc, between, eq, inArray, isNull, sql, TransactionRollbackError } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { config } from '../../config.ts';
import { db, type Tx } from '../../db/client.ts';
import { offers, orderEvents, orders, riders, type OfferRow, type OrderRow } from '../../db/schema.ts';
import { conflict, notFound } from '../../lib/errors.ts';
import { publishOrderChanged } from '../../lib/events.ts';
import type { Point } from '../../lib/geo.ts';
import { redis } from '../../redis.ts';
import { findNearbyRiders, type NearbyRider } from '../riders/location.ts';
import { occupyReservedSlot, releaseReservedSlot, reserveSlot } from './capacity.ts';
import { enqueueDispatch, enqueueOfferTimeout } from './queue.ts';
import { computeSurge, rankCandidates, searchRadiusKm, type HeldTrip, type RankedCandidate, type Trip } from './scoring.ts';

/** Riders considered for one order. If the nearest 300 are all busy, waiting is the answer. */
const MAX_CANDIDATES = 300;
const SWEEP_BATCH = 500;
const MAX_RETRY_MS = 30_000;
/** How long a rider who ignored an offer ranks behind the others. */
const COOLDOWN_SECONDS = 60;

/** Milliseconds from now on the database clock. now() would be the start of the transaction. */
const dbTimeIn = (ms: number) => sql<Date>`clock_timestamp() + ${ms} * interval '1 millisecond'`;
const dbNow = sql<Date>`clock_timestamp()`;

const waitsForRider = and(eq(orders.status, 'READY'), isNull(orders.riderId));
/** An order with a pending offer has no next_dispatch_at: that offer already holds a slot. */
const waitsForOffer = and(waitsForRider, sql`${orders.nextDispatchAt} IS NOT NULL`);
const isWaiting = (o: OrderRow) => o.status === 'READY' && o.riderId === null;
const tripOf = (o: Pick<OrderRow, 'pickupLat' | 'pickupLng' | 'dropLat' | 'dropLng'>): Trip => ({
  pickup: { lat: o.pickupLat, lng: o.pickupLng },
  drop: { lat: o.dropLat, lng: o.dropLng },
});

const KM_PER_DEGREE = 111.32;
const lngScale = (p: Point) => Math.cos((p.lat * Math.PI) / 180);

/** A square around the point instead of a circle: cheap in SQL and close enough here. */
function pickupWithin(p: Point, km: number) {
  const dLat = km / KM_PER_DEGREE;
  const dLng = dLat / lngScale(p);
  return and(
    between(orders.pickupLat, p.lat - dLat, p.lat + dLat),
    between(orders.pickupLng, p.lng - dLng, p.lng + dLng),
  );
}

function isUniqueViolation(err: unknown): boolean {
  for (let e = err; e instanceof Error; e = e.cause) {
    if ((e as { code?: string }).code === '23505') return true;
  }
  return false;
}

// ---------------------------------------------------------------- surge

export type Surge = { surge: number; waiting_orders: number; free_slots: number; online_riders: number; radius_km: number };

const SURGE_CACHE_MS = 1_000;
const SURGE_CACHE_CELLS = 1_000;
const SURGE_CELL_DEGREES = 0.045; // about 5 km
/** Riders counted around one pickup. More than this many nearby is no surge anyway. */
const SURGE_MAX_RIDERS = 1_000;
const surgeCache = new Map<string, { at: number; value: Promise<Surge> }>();

/**
 * Waiting READY orders per free slot of the riders who are online, cached for about a
 * second. With a point: only within reach of it, so trouble in one part of the map does
 * not change dispatch in another. Without: everywhere, for ops.
 */
export function getSurge(near?: Point): Promise<Surge> {
  const cell = near ? `${Math.floor(near.lat / SURGE_CELL_DEGREES)},${Math.floor(near.lng / SURGE_CELL_DEGREES)}` : 'all';
  const cached = surgeCache.get(cell);
  if (cached && Date.now() - cached.at < SURGE_CACHE_MS) return cached.value;
  if (surgeCache.size >= SURGE_CACHE_CELLS) surgeCache.clear();
  const value = readSurge(near);
  surgeCache.set(cell, { at: Date.now(), value });
  value.catch(() => surgeCache.delete(cell));
  return value;
}

async function readSurge(near?: Point): Promise<Surge> {
  const online = near
    ? (await findNearbyRiders(near, config.DISPATCH_MAX_RADIUS_KM, SURGE_MAX_RIDERS)).map((r) => r.rider_id)
    : await redis.zrangebyscore('riders:seen', Date.now() - config.RIDER_OFFLINE_AFTER_MS, '+inf');
  const [waiting, free] = await Promise.all([
    db.$count(
      orders,
      and(
        waitsForOffer,
        // Orders nobody could serve for this long say nothing about demand now.
        sql`${orders.readyAt} > now() - interval '30 minutes'`,
        near && pickupWithin(near, config.DISPATCH_MAX_RADIUS_KM),
      ),
    ),
    db
      .select({
        slots: sql<number>`coalesce(sum(${riders.capacity} - ${riders.activeOrders} - ${riders.pendingOffers}), 0)::int`,
      })
      .from(riders)
      .where(sql`${riders.id} = ANY(${sql.param(online)}::uuid[])`),
  ]);
  const freeSlots = free[0]!.slots;
  const surge = computeSurge(waiting, freeSlots);
  return {
    surge: Math.round(surge * 100) / 100,
    waiting_orders: waiting,
    free_slots: freeSlots,
    online_riders: online.length,
    radius_km: searchRadiusKm(0, surge),
  };
}

// ---------------------------------------------------------------- cooldown

const cooldownKey = (riderId: string) => `dispatch:cooldown:${riderId}`;

/** Only affects ranking, so losing it in Redis costs nothing but a slower offer. */
async function startCooldown(riderId: string): Promise<void> {
  await redis
    .set(cooldownKey(riderId), '1', 'EX', COOLDOWN_SECONDS)
    .catch((err: Error) => console.error('startCooldown failed', err.message));
}

/** Not awaited by callers in a request: they must not wait for Redis. */
async function clearCooldown(riderId: string): Promise<void> {
  await redis.del(cooldownKey(riderId)).catch((err: Error) => console.error('clearCooldown failed', err.message));
}

// ---------------------------------------------------------------- dispatch

/**
 * offered: an offer went out. no_rider: nobody free, retry is scheduled.
 * skipped: nothing to do, or another worker has this order.
 */
export type DispatchResult = 'offered' | 'no_rider' | 'skipped';

/** Rolls the transaction back when the database says another worker already made the offer. */
class LostRace extends Error {}

/**
 * `woken`: an extra try because a rider nearby became free. If it finds nobody it leaves
 * the retry schedule alone, or frequent wake-ups would keep pushing the next retry away.
 */
export async function dispatchOrder(orderId: string, { woken = false } = {}): Promise<DispatchResult> {
  const order = await db.query.orders.findFirst({ where: eq(orders.id, orderId) });
  if (!order || !isWaiting(order) || !order.nextDispatchAt) return 'skipped';

  // Everything here is a hint read outside the transaction: a stale value can cost a
  // retry, never a double assignment.
  const { surge } = await getSurge(tripOf(order).pickup);
  const radiusKm = searchRadiusKm(order.dispatchAttempts, surge);
  const nearby = await findNearbyRiders(tripOf(order).pickup, radiusKm, MAX_CANDIDATES);
  const ranked = await rankNearby(order, nearby, surge);

  let offerId: string | null;
  try {
    const outcome = await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update', { skipLocked: true });
      if (!locked || !isWaiting(locked)) return null;
      // Read under the lock: a parallel run may have made an offer since the ranking.
      const past = await tx
        .select({ riderId: offers.riderId, status: offers.status, round: offers.round })
        .from(offers)
        .where(eq(offers.orderId, orderId));
      if (past.some((o) => o.status === 'PENDING')) return null;
      const asked = new Set(past.filter((o) => o.round === locked.dispatchRound).map((o) => o.riderId));
      const candidates = ranked.filter((c) => !asked.has(c.riderId));

      const offer = await offerToFirstFree(tx, locked, candidates, { surge, radiusKm, nearby });
      if (!offer && !woken) {
        const askedAndFree = ranked.length - candidates.length;
        await scheduleRetry(tx, locked, { radiusKm, inRange: nearby.length, askedAndFree });
      }
      return { offerId: offer?.id ?? null };
    });
    if (!outcome) return 'skipped';
    offerId = outcome.offerId;
  } catch (err) {
    if (err instanceof LostRace || isUniqueViolation(err)) return 'skipped';
    throw err;
  }

  if (!offerId) return 'no_rider';
  await enqueueOfferTimeout(offerId);
  return 'offered';
}

/** Riders in range with room for one more order, best first. */
async function rankNearby(order: OrderRow, nearby: NearbyRider[], surge: number): Promise<RankedCandidate[]> {
  if (nearby.length === 0) return [];
  const ids = nearby.map((r) => r.rider_id);
  const inRange = sql`ANY(${sql.param(ids)}::uuid[])`;
  const trip = {
    orderId: orders.id,
    pickupLat: orders.pickupLat,
    pickupLng: orders.pickupLng,
    dropLat: orders.dropLat,
    dropLng: orders.dropLng,
  };
  const [cooling, free, assigned, offered] = await Promise.all([
    redis.mget(ids.map(cooldownKey)),
    db
      .select({ id: riders.id, load: sql<number>`${riders.activeOrders} + ${riders.pendingOffers}` })
      .from(riders)
      .where(and(sql`${riders.id} = ${inRange}`, sql`${riders.activeOrders} + ${riders.pendingOffers} < ${riders.capacity}`)),
    db
      .select({ riderId: orders.riderId, ...trip })
      .from(orders)
      .where(and(sql`${orders.riderId} = ${inRange}`, eq(orders.status, 'READY'))),
    db
      .select({ riderId: offers.riderId, ...trip })
      .from(offers)
      .innerJoin(orders, eq(orders.id, offers.orderId))
      .where(and(sql`${offers.riderId} = ${inRange}`, eq(offers.status, 'PENDING'), eq(orders.status, 'READY'))),
  ]);

  const held = new Map<string, HeldTrip[]>();
  for (const row of [...assigned, ...offered]) {
    const list = held.get(row.riderId!) ?? [];
    list.push({ orderId: row.orderId, ...tripOf(row) });
    held.set(row.riderId!, list);
  }
  const loadOf = new Map(free.map((r) => [r.id, r.load]));
  const coolingDown = new Set(ids.filter((_, i) => cooling[i] !== null));
  const candidates = nearby
    .filter((r) => loadOf.has(r.rider_id))
    .map((r) => ({
      riderId: r.rider_id,
      distanceKm: r.distance_km,
      load: loadOf.get(r.rider_id)!,
      held: held.get(r.rider_id) ?? [],
      stale: r.seen_ms_ago > config.RIDER_STALE_AFTER_MS,
      coolingDown: coolingDown.has(r.rider_id),
    }));
  return rankCandidates(tripOf(order), candidates, surge);
}

async function offerToFirstFree(
  tx: Tx,
  order: OrderRow,
  ranked: RankedCandidate[],
  search: { surge: number; radiusKm: number; nearby: NearbyRider[] },
): Promise<OfferRow | null> {
  if (ranked.length === 0) return null;
  // No next_dispatch_at while an offer is out: its end sets it again, and so does scheduleRetry.
  await tx.update(orders).set({ nextDispatchAt: null, updatedAt: dbNow }).where(eq(orders.id, order.id));

  for (const candidate of ranked) {
    // Dispatchers for one area want the same riders, so the slot is reserved last: the rider
    // row is then locked for the commit only.
    //
    // One savepoint per rider. When reserveSlot waits for another transaction and then
    // finds the rider full, Postgres keeps that rider row locked. Holding it while waiting
    // for the next rider could deadlock two dispatchers; rolling back to the savepoint
    // releases it.
    const offer = await tx
      .transaction(async (sp) => {
        const [row] = await sp
          .insert(offers)
          .values({
            orderId: order.id,
            riderId: candidate.riderId,
            round: order.dispatchRound,
            distanceKm: candidate.distanceKm,
            // The facts behind the choice, read by the "explain this assignment" endpoint.
            reason: {
              candidates: search.nearby.length,
              radius_km: search.radiusKm,
              surge: search.surge,
              // By distance among everyone in range, so rank 3 means two nearer riders were passed over.
              rank: search.nearby.findIndex((r) => r.rider_id === candidate.riderId) + 1,
              score_km: candidate.scoreKm,
              batched_with: candidate.batchedWith,
              stale: candidate.stale,
              cooled_down: candidate.coolingDown,
            },
            expiresAt: dbTimeIn(config.OFFER_TTL_MS),
          })
          // A conflict means the partial unique index already holds a live offer.
          .onConflictDoNothing()
          .returning();
        if (!row) throw new LostRace();
        await sp.insert(orderEvents).values({
          orderId: order.id,
          type: 'OFFER_SENT',
          data: {
            offer_id: row.id,
            rider_id: row.riderId,
            distance_km: row.distanceKm,
            round: row.round,
            batched_with: candidate.batchedWith,
            expires_at: row.expiresAt.toISOString(),
          },
          at: dbNow,
        });
        if (!(await reserveSlot(sp, candidate.riderId))) return sp.rollback();
        return row;
      })
      .catch((err: unknown) => {
        if (err instanceof TransactionRollbackError) return null;
        throw err;
      });
    if (offer) return offer;
  }
  // Every one of them filled up since the ranking.
  await tx.update(orders).set({ nextDispatchAt: order.nextDispatchAt }).where(eq(orders.id, order.id));
  return null;
}

async function scheduleRetry(
  tx: Tx,
  order: OrderRow,
  seen: { radiusKm: number; inRange: number; askedAndFree: number },
): Promise<void> {
  // Riders with room who already had their turn may be asked again in a new round.
  const nextRound = seen.askedAndFree > 0;
  // Back off, so orders nobody can serve do not crowd out the rest. A rider who becomes
  // free nearby wakes the order before that: see ordersNear.
  const delay = Math.min(MAX_RETRY_MS, config.DISPATCH_RETRY_MS * 2 ** Math.floor(order.dispatchAttempts / 5));
  await tx
    .update(orders)
    .set({
      dispatchAttempts: sql`${orders.dispatchAttempts} + 1`,
      dispatchRound: nextRound ? sql`${orders.dispatchRound} + 1` : orders.dispatchRound,
      nextDispatchAt: dbTimeIn(delay),
    })
    .where(eq(orders.id, order.id));

  const logged = await tx.$count(
    orderEvents,
    and(
      eq(orderEvents.orderId, order.id),
      eq(orderEvents.type, 'NO_RIDER_FOUND'),
      sql`(${orderEvents.data}->>'round')::int = ${order.dispatchRound}`,
    ),
  );
  if (logged > 0) return;
  await tx.insert(orderEvents).values({
    orderId: order.id,
    type: 'NO_RIDER_FOUND',
    data: {
      round: order.dispatchRound,
      radius_km: seen.radiusKm,
      riders_in_range: seen.inRange,
      riders_already_asked: seen.askedAndFree,
    },
    at: dbNow,
  });
}

// ---------------------------------------------------------------- offers

type LockedOffer = { order: OrderRow; offer: OfferRow; expired: boolean };

/** Order row first, then offer row. Everyone who changes an offer takes both in this order. */
async function lockOffer(tx: Tx, offerId: string, orderIds: string[]): Promise<LockedOffer & { orders: OrderRow[] }> {
  // Several orders are locked in id order, so two accepts of one batch cannot deadlock.
  const locked = await tx.select().from(orders).where(inArray(orders.id, orderIds)).orderBy(asc(orders.id)).for('update');
  // The deadline is checked once the order lock is held: a request that waited past it is late.
  const [row] = await tx
    .select({ offer: offers, expired: sql<boolean>`${offers.expiresAt} <= clock_timestamp()` })
    .from(offers)
    .where(eq(offers.id, offerId))
    .for('update');
  const { offer, expired } = row!;
  return { order: locked.find((o) => o.id === offer.orderId)!, offer, expired, orders: locked };
}

async function findRiderOffer(tx: Tx, riderId: string, offerId: string): Promise<OfferRow> {
  const [offer] = await tx.select().from(offers).where(and(eq(offers.id, offerId), eq(offers.riderId, riderId)));
  if (!offer) throw notFound('Offer');
  return offer;
}

function assertOpen({ offer, expired }: LockedOffer): void {
  if (offer.status === 'ACCEPTED') throw conflict('OFFER_ALREADY_ACCEPTED', 'This offer was already accepted');
  if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && expired)) {
    throw conflict('OFFER_EXPIRED', 'This offer expired', { expires_at: offer.expiresAt.toISOString() });
  }
  if (offer.status !== 'PENDING') throw conflict('OFFER_NOT_AVAILABLE', `This offer is ${offer.status.toLowerCase()}`);
}

/**
 * The only place an order gets a rider. The order row lock serialises it against
 * expiry, cancellation, dispatch and other accepts; the partial unique indexes and
 * the capacity CHECK hold even if that reasoning is wrong.
 */
export async function acceptOffer(riderId: string, offerId: string): Promise<{ offer: OfferRow; order: OrderRow }> {
  const result = await db
    .transaction(async (tx) => {
      const seen = await findRiderOffer(tx, riderId, offerId);
      const partners = await batchPartners(tx, seen);
      const locked = await lockOffer(tx, offerId, [seen.orderId, ...partners]);
      assertOpen(locked);
      if (!isWaiting(locked.order)) throw conflict('ORDER_NOT_AVAILABLE', 'This order no longer needs a rider');

      // Partners this rider has really accepted and not yet picked up share one batch.
      const batch = locked.orders.filter((o) => o.id !== seen.orderId && o.riderId === riderId && o.status === 'READY');
      const batchId = batch.length > 0 ? (batch.find((o) => o.batchId)?.batchId ?? randomUUID()) : null;
      const unbatched = batch.filter((o) => !o.batchId).map((o) => o.id);
      if (unbatched.length > 0) await tx.update(orders).set({ batchId }).where(inArray(orders.id, unbatched));

      const [offer] = await tx
        .update(offers)
        .set({ status: 'ACCEPTED', respondedAt: dbNow })
        .where(eq(offers.id, offerId))
        .returning();
      const [order] = await tx
        .update(orders)
        .set({ riderId, assignedAt: dbNow, nextDispatchAt: null, batchId, updatedAt: dbNow })
        .where(eq(orders.id, seen.orderId))
        .returning();
      await tx.insert(orderEvents).values({
        orderId: seen.orderId,
        type: 'OFFER_ACCEPTED',
        actorRole: 'rider',
        actorId: riderId,
        data: { offer_id: offerId, rider_id: riderId, batch_id: batchId },
        at: dbNow,
      });
      await occupyReservedSlot(tx, riderId);
      return { offer: offer!, order: order! };
    })
    .catch((err: unknown) => {
      if (isUniqueViolation(err)) throw conflict('ORDER_NOT_AVAILABLE', 'This order already has a rider');
      throw err;
    });
  // Not awaited: with Redis down it would hold up a response for a change that is committed.
  void publishOrderChanged(result.order);
  void clearCooldown(riderId);
  return result;
}

/**
 * Orders offered to the same rider as one batch with this one. The link is stored on
 * whichever offer came second, so it is looked up in both directions.
 */
async function batchPartners(tx: Tx, offer: OfferRow): Promise<string[]> {
  const rows = await tx
    .select({ orderId: offers.orderId })
    .from(offers)
    .where(
      and(
        eq(offers.riderId, offer.riderId),
        inArray(offers.status, ['PENDING', 'ACCEPTED']),
        sql`${offers.reason}->>'batched_with' = ${offer.orderId}`,
      ),
    );
  const ids = new Set(rows.map((r) => r.orderId));
  if (typeof offer.reason.batched_with === 'string') ids.add(offer.reason.batched_with);
  ids.delete(offer.orderId);
  return [...ids];
}

export async function rejectOffer(riderId: string, offerId: string): Promise<OfferRow> {
  const offer = await db.transaction(async (tx) => {
    const seen = await findRiderOffer(tx, riderId, offerId);
    const locked = await lockOffer(tx, offerId, [seen.orderId]);
    assertOpen(locked);
    return closeOffer(tx, locked, 'REJECTED');
  });
  void clearCooldown(riderId);
  await enqueueDispatch(offer.orderId);
  return offer;
}

/** Ends an unanswered offer. A no-op when it was answered, or when its time is not up yet. */
export async function expireOffer(offerId: string): Promise<boolean> {
  const expired = await db.transaction(async (tx) => {
    const [seen] = await tx.select().from(offers).where(eq(offers.id, offerId));
    if (!seen || seen.status !== 'PENDING') return null;
    const locked = await lockOffer(tx, offerId, [seen.orderId]);
    if (locked.offer.status !== 'PENDING' || !locked.expired) return null;
    return closeOffer(tx, locked, 'EXPIRED');
  });
  if (!expired) return false;
  await startCooldown(expired.riderId); // before the next dispatch ranks this rider again
  await enqueueDispatch(expired.orderId);
  return true;
}

async function closeOffer(tx: Tx, { order, offer }: LockedOffer, status: 'REJECTED' | 'EXPIRED'): Promise<OfferRow> {
  const [closed] = await tx.update(offers).set({ status, respondedAt: dbNow }).where(eq(offers.id, offer.id)).returning();
  // Due at once, in the same commit: if the enqueue is lost, the sweeper finds the order.
  if (isWaiting(order)) await tx.update(orders).set({ nextDispatchAt: dbNow }).where(eq(orders.id, order.id));
  await tx.insert(orderEvents).values({
    orderId: order.id,
    type: status === 'REJECTED' ? 'OFFER_REJECTED' : 'OFFER_EXPIRED',
    actorRole: status === 'REJECTED' ? 'rider' : 'system',
    actorId: status === 'REJECTED' ? offer.riderId : null,
    data: { offer_id: offer.id, rider_id: offer.riderId, round: offer.round },
    at: dbNow,
  });
  await releaseReservedSlot(tx, offer.riderId);
  return closed!;
}

// ---------------------------------------------------------------- recovery

/** Expires offers whose timeout job was lost or late. */
export async function expireDueOffers(): Promise<number> {
  const due = await db
    .select({ id: offers.id })
    .from(offers)
    .where(and(eq(offers.status, 'PENDING'), sql`${offers.expiresAt} <= now()`))
    .orderBy(asc(offers.expiresAt))
    .limit(SWEEP_BATCH);
  let expired = 0;
  for (const { id } of due) if (await expireOffer(id)) expired++;
  return expired;
}

/**
 * Claims orders that need a rider and enqueues them, first due first, so no order can keep
 * another from its turn. Pushing next_dispatch_at forward is the claim: if this process dies
 * before enqueueing, the order comes up again after DISPATCH_RETRY_MS. SKIP LOCKED lets
 * several sweepers run.
 */
export async function claimWaitingOrders(): Promise<string[]> {
  const due = db.$with('due').as(
    db
      .select({ id: orders.id })
      .from(orders)
      .where(and(waitsForRider, sql`${orders.nextDispatchAt} <= now()`))
      .orderBy(asc(orders.nextDispatchAt))
      .limit(SWEEP_BATCH)
      .for('update', { skipLocked: true }),
  );
  const rows = await db
    .with(due)
    .update(orders)
    .set({ nextDispatchAt: dbTimeIn(config.DISPATCH_RETRY_MS) })
    .from(due)
    .where(eq(orders.id, due.id))
    .returning({ id: orders.id });
  await Promise.all(rows.map((r) => enqueueDispatch(r.id)));
  return rows.map((r) => r.id);
}

/** Waiting orders a rider at this point could take, nearest first, whether or not their retry is due. */
export async function ordersNear(p: Point, limit: number): Promise<string[]> {
  const squaredDistance = sql`(${orders.pickupLat} - ${p.lat}::float8) ^ 2 + ((${orders.pickupLng} - ${p.lng}::float8) * ${lngScale(p)}::float8) ^ 2`;
  const rows = await db
    .select({ id: orders.id })
    .from(orders)
    .where(and(waitsForOffer, pickupWithin(p, config.DISPATCH_MAX_RADIUS_KM)))
    .orderBy(squaredDistance)
    .limit(limit);
  return rows.map((r) => r.id);
}
