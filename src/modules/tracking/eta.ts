import { config } from '../../config.ts';
import type { OrderRow } from '../../db/schema.ts';
import { haversineKm, type Point } from '../../lib/geo.ts';

export type Eta = { eta_seconds: number; eta_minutes: number; eta_at: string };

const MINUTE = 60;
/** Handing the food over, at the restaurant or at the door. */
const HANDOVER_SECONDS = 1 * MINUTE;
/** Food not ready yet: a rider gets there about when it is, then picks it up. */
const PICKUP_SECONDS = 3 * MINUTE;
/** Food ready, nobody assigned: finding a rider plus the ride to the restaurant. */
const FIND_RIDER_SECONDS = 4 * MINUTE;
const MIN_PREP_SECONDS = 1 * MINUTE;

const travelSeconds = (from: Point, to: Point) =>
  ((haversineKm(from, to) * config.ROAD_FACTOR) / config.RIDER_SPEED_KMH) * 3600;

function remainingSeconds(order: OrderRow, rider: Point | null, now: Date): number | null {
  const pickup: Point = { lat: order.pickupLat, lng: order.pickupLng };
  const drop: Point = { lat: order.dropLat, lng: order.dropLng };
  // An assigned rider whose position is unknown is assumed to be at the restaurant.
  const from = rider ?? pickup;

  switch (order.status) {
    case 'PLACED':
    case 'ACCEPTED': {
      const cooking = order.acceptedAt ? (now.getTime() - order.acceptedAt.getTime()) / 1000 : 0;
      const prep = Math.max(MIN_PREP_SECONDS, config.PREP_MINUTES * MINUTE - Math.max(0, cooking));
      return prep + PICKUP_SECONDS + travelSeconds(pickup, drop);
    }
    case 'READY':
      if (!order.riderId) return FIND_RIDER_SECONDS + travelSeconds(pickup, drop);
      return travelSeconds(from, pickup) + HANDOVER_SECONDS + travelSeconds(pickup, drop);
    case 'PICKED_UP':
      return travelSeconds(from, drop) + HANDOVER_SECONDS;
    case 'DELIVERED':
    case 'CANCELLED':
      return null;
  }
}

/** Pure function. null once DELIVERED or CANCELLED. */
export function computeEta(order: OrderRow, rider: Point | null, now: Date = new Date()): Eta | null {
  const remaining = remainingSeconds(order, rider, now);
  if (remaining === null) return null;
  const seconds = Math.round(remaining);
  return {
    eta_seconds: seconds,
    eta_minutes: Math.max(1, Math.ceil(seconds / MINUTE)),
    eta_at: new Date(now.getTime() + seconds * 1000).toISOString(),
  };
}
