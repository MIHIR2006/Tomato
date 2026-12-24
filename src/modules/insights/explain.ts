import { and, asc, eq } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import { offers, orderEvents, type OfferRow, type OrderRow } from '../../db/schema.ts';
import type { Actor } from '../../plugins/auth.ts';

export type Explained = {
  offer_id: string;
  rider_id: string;
  round: number;
  distance_km: number;
  reason: Record<string, unknown>;
  outcome: 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED';
  seconds_to_answer: number | null;
};

const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth'];
const ordinal = (i: number) => ORDINALS[i] ?? `${i + 1}th`;
const seconds = (from: Date, to: Date) => Math.max(0, Math.round((to.getTime() - from.getTime()) / 1000));

function clause(offer: OfferRow, i: number): string {
  const who = `the ${ordinal(i)}, ${Number(offer.distanceKm.toFixed(1))} km away,`;
  const after = offer.respondedAt ? ` after ${seconds(offer.createdAt, offer.respondedAt)} s` : '';
  switch (offer.status) {
    case 'ACCEPTED':
      return `${who} accepted${after}`;
    case 'REJECTED':
      return `${who} declined${after}`;
    case 'EXPIRED':
      return `${who} did not answer in ${seconds(offer.createdAt, offer.expiresAt)} s`;
    case 'CANCELLED':
      return `${who} had the offer withdrawn${after}`;
    default:
      return `${who} has not answered yet`;
  }
}

function summarise(rows: OfferRow[], noRiderFound: boolean): string {
  if (rows.length === 0) {
    return noRiderFound
      ? 'No rider has been offered this order: none was free within range.'
      : 'No rider has been offered this order yet.';
  }
  const riders = new Set(rows.map((o) => o.riderId)).size;
  // A repeat offer in a later round goes to the same rider, so count offers and riders apart.
  const head =
    riders === rows.length
      ? `Offered to ${riders} rider${riders === 1 ? '' : 's'}.`
      : `Offered ${rows.length} times to ${riders} rider${riders === 1 ? '' : 's'}.`;
  // Long histories are cut in the middle: how it began and how it stands matter most.
  const shown = rows.map(clause).filter((_, i) => rows.length <= 4 || i < 2 || i === rows.length - 1);
  if (rows.length > 4) shown.splice(2, 0, `${rows.length - 3} more offers were not taken`);
  const body = shown.join('; ');
  return `${head} ${body[0]!.toUpperCase()}${body.slice(1)}.`;
}

/** The caller has already checked that the actor is a party to the order. */
export async function explainDispatch(order: OrderRow, actor: Actor) {
  const [rows, noRider] = await Promise.all([
    db.select().from(offers).where(eq(offers.orderId, order.id)).orderBy(asc(offers.createdAt), asc(offers.id)),
    db.$count(orderEvents, and(eq(orderEvents.orderId, order.id), eq(orderEvents.type, 'NO_RIDER_FOUND'))),
  ]);
  const hidesOthers = actor.role === 'customer' || actor.role === 'rider';

  const explained: Explained[] = rows.map((o) => {
    // batched_with is another order's id, which may belong to another customer.
    const { batched_with, ...reason } = o.reason;
    return {
      offer_id: o.id,
      rider_id: hidesOthers && o.riderId !== order.riderId && o.riderId !== actor.id ? o.riderId.slice(0, 8) : o.riderId,
      round: o.round,
      distance_km: o.distanceKm,
      reason: actor.role === 'admin' ? o.reason : { ...reason, batched: Boolean(batched_with) },
      outcome: o.status,
      seconds_to_answer: o.respondedAt ? seconds(o.createdAt, o.respondedAt) : null,
    };
  });
  return {
    order_id: order.id,
    status: order.status,
    rider_id: order.riderId,
    offers: explained,
    summary: summarise(rows, noRider > 0),
  };
}
