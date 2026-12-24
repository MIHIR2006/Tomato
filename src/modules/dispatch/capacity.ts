import { and, eq, sql } from 'drizzle-orm';
import type { Tx } from '../../db/client.ts';
import { riders } from '../../db/schema.ts';

/**
 * Rider slot accounting. Every caller already holds the ORDER row lock and calls
 * these LAST in its transaction. Lock order is therefore always
 * order, then offer, then rider, so these transactions cannot deadlock.
 */

/** Claims a slot for a new offer. False when the rider is full: pick someone else. */
export async function reserveSlot(tx: Tx, riderId: string): Promise<boolean> {
  const rows = await tx
    .update(riders)
    .set({ pendingOffers: sql`${riders.pendingOffers} + 1` })
    .where(and(eq(riders.id, riderId), sql`${riders.activeOrders} + ${riders.pendingOffers} < ${riders.capacity}`))
    .returning({ id: riders.id });
  return rows.length === 1;
}

/** Offer expired, rejected or cancelled. */
export async function releaseReservedSlot(tx: Tx, riderId: string): Promise<void> {
  await tx.update(riders).set({ pendingOffers: sql`${riders.pendingOffers} - 1` }).where(eq(riders.id, riderId));
}

/** Offer accepted: the reserved slot becomes a carried order. Load does not change. */
export async function occupyReservedSlot(tx: Tx, riderId: string): Promise<void> {
  await tx
    .update(riders)
    .set({ pendingOffers: sql`${riders.pendingOffers} - 1`, activeOrders: sql`${riders.activeOrders} + 1` })
    .where(eq(riders.id, riderId));
}

/** Order delivered, or cancelled after a rider had accepted it. */
export async function releaseOccupiedSlot(tx: Tx, riderId: string): Promise<void> {
  await tx.update(riders).set({ activeOrders: sql`${riders.activeOrders} - 1` }).where(eq(riders.id, riderId));
}
