import { config } from '../../config.ts';
import { haversineKm, type Point } from '../../lib/geo.ts';

/** Two orders fit on one route when both ends are this close. */
export const BATCH_PICKUP_KM = 0.3;
export const BATCH_DROP_KM = 1.5;
const BATCH_BONUS_KM = 1;
const BATCH_BONUS_SURGE_KM = 1.5;
/** More orders waiting than free slots. */
const SURGE_THRESHOLD = 1;

export type Trip = { pickup: Point; drop: Point };
export type HeldTrip = Trip & { orderId: string };
export type Candidate = {
  riderId: string;
  distanceKm: number;
  /** Orders in hand plus pending offers. */
  load: number;
  /** Orders the rider already holds that are still waiting at a restaurant. */
  held: HeldTrip[];
  /** Missed at least one ping: still online, but may be gone. */
  stale: boolean;
  /** Let an offer run out moments ago without answering. */
  coolingDown: boolean;
};
export type RankedCandidate = {
  riderId: string;
  distanceKm: number;
  scoreKm: number;
  batchedWith: string | null;
  stale: boolean;
  coolingDown: boolean;
};

export function computeSurge(waitingOrders: number, freeSlots: number): number {
  return waitingOrders / Math.max(1, freeSlots);
}

/** Widens with failed attempts and with surge, never past the configured maximum. */
export function searchRadiusKm(attempts: number, surge: number): number {
  const factor = 1 + 0.2 * attempts + 0.5 * Math.max(0, surge - SURGE_THRESHOLD);
  return Math.min(config.DISPATCH_MAX_RADIUS_KM, config.DISPATCH_RADIUS_KM * factor);
}

export function fitsOneRoute(a: Trip, b: Trip): boolean {
  return haversineKm(a.pickup, b.pickup) <= BATCH_PICKUP_KM && haversineKm(a.drop, b.drop) <= BATCH_DROP_KM;
}

/** Fresh riders first, then stale ones, then those cooling down. */
const tier = (c: { stale: boolean; coolingDown: boolean }) => (c.coolingDown ? 2 : c.stale ? 1 : 0);

/**
 * Lowest score first within a tier. The score is the distance to the pickup, minus a bonus for a
 * rider who can carry this order together with one they already hold. Without such
 * a match the nearest rider always wins; load only breaks exact ties. The tiers keep
 * a phone that went silent from holding an order for a full offer while others could answer.
 */
export function rankCandidates(order: Trip, candidates: Candidate[], surge: number): RankedCandidate[] {
  const bonus = surge > SURGE_THRESHOLD ? BATCH_BONUS_SURGE_KM : BATCH_BONUS_KM;
  return candidates
    .map((c) => {
      const batchedWith = c.held.find((h) => fitsOneRoute(order, h))?.orderId ?? null;
      return { ...c, batchedWith, scoreKm: c.distanceKm - (batchedWith ? bonus : 0) };
    })
    .sort(
      (a, b) =>
        tier(a) - tier(b) ||
        a.scoreKm - b.scoreKm ||
        a.distanceKm - b.distanceKm ||
        a.load - b.load,
    );
}
