import { describe, expect, it } from 'vitest';
import { offsetPoint, type Point } from '../../src/lib/geo.ts';
import { computeSurge, rankCandidates, searchRadiusKm, type Candidate, type Trip } from '../../src/modules/dispatch/scoring.ts';

const PICKUP: Point = { lat: 12.9716, lng: 77.5946 };
const order: Trip = { pickup: PICKUP, drop: offsetPoint(PICKUP, 3, 90) };

const rider = (riderId: string, distanceKm: number, extra: Partial<Candidate> = {}): Candidate => ({
  riderId,
  distanceKm,
  load: 0,
  held: [],
  stale: false,
  coolingDown: false,
  ...extra,
});
const holding = (pickupKm: number, dropKm: number) => ({
  load: 1,
  held: [{ orderId: 'held', pickup: offsetPoint(order.pickup, pickupKm, 0), drop: offsetPoint(order.drop, dropKm, 0) }],
});
const ids = (ranked: Array<{ riderId: string }>) => ranked.map((r) => r.riderId);

describe('rankCandidates', () => {
  it('puts the nearest rider first', () => {
    const ranked = rankCandidates(order, [rider('far', 3), rider('near', 0.4), rider('mid', 1.2)], 0);
    expect(ids(ranked)).toEqual(['near', 'mid', 'far']);
    expect(ranked[0]).toMatchObject({ distanceKm: 0.4, scoreKm: 0.4, batchedWith: null });
  });

  it('prefers the nearest rider however busy they are, load only breaks ties', () => {
    expect(ids(rankCandidates(order, [rider('idle', 1.01), rider('busy', 1, { load: 1 })], 0))).toEqual(['busy', 'idle']);
    expect(ids(rankCandidates(order, [rider('busy', 1, { load: 1 }), rider('idle', 1)], 0))).toEqual(['idle', 'busy']);
  });

  it('gives a rider on the same route a head start of 1 km', () => {
    const [first] = rankCandidates(order, [rider('near', 1), rider('batch', 1.9, holding(0.1, 0.5))], 0);
    expect(first).toMatchObject({ riderId: 'batch', batchedWith: 'held', distanceKm: 1.9 });
    expect(first!.scoreKm).toBeCloseTo(0.9);
    expect(ids(rankCandidates(order, [rider('idle', 0.2), rider('batch', 0.7, holding(0, 0.5))], 0))).toEqual(['batch', 'idle']);
    expect(ids(rankCandidates(order, [rider('near', 1), rider('batch', 2.1, holding(0.1, 0.5))], 0))).toEqual(['near', 'batch']);
  });

  it('raises the head start to 1.5 km under surge', () => {
    const riders = [rider('near', 1), rider('batch', 2.4, holding(0.1, 0.5))];
    expect(ids(rankCandidates(order, riders, 1))).toEqual(['near', 'batch']);
    expect(ids(rankCandidates(order, riders, 1.5))).toEqual(['batch', 'near']);
  });

  it('ranks riders in cooldown behind everyone else, nearest of them first', () => {
    const cooling = { coolingDown: true };
    const riders = [rider('cold-far', 0.5, cooling), rider('cold-near', 0.1, cooling), rider('far', 4)];
    expect(ids(rankCandidates(order, riders, 0))).toEqual(['far', 'cold-near', 'cold-far']);
  });

  it('ranks fresh riders first, then stale ones, then those cooling down', () => {
    const riders = [
      rider('cold-and-stale', 0.1, { coolingDown: true, stale: true }),
      rider('cold', 0.2, { coolingDown: true }),
      rider('stale-batch', 0.4, { stale: true, ...holding(0.1, 0.5) }),
      rider('stale', 0.3, { stale: true }),
      rider('fresh', 4),
    ];
    expect(ids(rankCandidates(order, riders, 0))).toEqual(['fresh', 'stale-batch', 'stale', 'cold-and-stale', 'cold']);
    const allStale = [rider('far', 2, { stale: true }), rider('near', 1, { stale: true })];
    expect(ids(rankCandidates(order, allStale, 0))).toEqual(['near', 'far']);
  });

  it('gives no bonus when the drop or the pickup is too far', () => {
    for (const held of [holding(0.1, 1.7), holding(0.4, 0.5)]) {
      const ranked = rankCandidates(order, [rider('near', 1), rider('busy', 1.2, held)], 0);
      expect(ids(ranked)).toEqual(['near', 'busy']);
      expect(ranked[1]).toMatchObject({ batchedWith: null, scoreKm: 1.2 });
    }
  });
});

describe('surge', () => {
  it('is waiting orders per free slot and survives zero free slots', () => {
    expect(computeSurge(10, 20)).toBe(0.5);
    expect(computeSurge(6, 2)).toBe(3);
    expect(computeSurge(4, 0)).toBe(4);
    expect(computeSurge(0, 0)).toBe(0);
  });

  it('keeps the base radius without surge or failed attempts', () => {
    expect(searchRadiusKm(0, 0)).toBe(5);
    expect(searchRadiusKm(0, 1)).toBe(5);
  });

  it('widens with surge and with attempts, up to the maximum', () => {
    expect(searchRadiusKm(0, 2)).toBeCloseTo(7.5);
    expect(searchRadiusKm(2, 0)).toBeCloseTo(7);
    expect(searchRadiusKm(2, 2)).toBeGreaterThan(searchRadiusKm(0, 2));
    expect(searchRadiusKm(500, 0)).toBe(12);
    expect(searchRadiusKm(0, 500)).toBe(12);
  });
});
