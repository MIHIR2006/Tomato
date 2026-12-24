import { describe, expect, it } from 'vitest';
import type { OrderRow, OrderStatus } from '../../src/db/schema.ts';
import { offsetPoint, type Point } from '../../src/lib/geo.ts';
import { computeEta } from '../../src/modules/tracking/eta.ts';

// Defaults: 22 km/h, road factor 1.35, 12 minutes of preparation.
const NOW = new Date('2026-01-10T12:00:00.000Z');
const PICKUP: Point = { lat: 12.9716, lng: 77.5946 };
const DROP = offsetPoint(PICKUP, 3, 45);
const ride = (km: number) => (km * 1.35 * 3600) / 22;
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

function order(status: OrderStatus, extra: Partial<OrderRow> = {}): OrderRow {
  return {
    status,
    riderId: null,
    acceptedAt: null,
    pickupLat: PICKUP.lat,
    pickupLng: PICKUP.lng,
    dropLat: DROP.lat,
    dropLng: DROP.lng,
    ...extra,
  } as OrderRow;
}
const seconds = (o: OrderRow, rider: Point | null = null) => computeEta(o, rider, NOW)!.eta_seconds;
/** Within 1%: offsetPoint and haversine use slightly different earth models. */
const near = (actual: number, expected: number) => expect(Math.abs(actual - expected)).toBeLessThan(expected * 0.01);

describe('computeEta', () => {
  it('PLACED: full preparation, pickup and the ride', () => {
    near(seconds(order('PLACED')), 12 * 60 + 3 * 60 + ride(3));
  });

  it('ACCEPTED: counts preparation down from accepted_at', () => {
    near(seconds(order('ACCEPTED', { acceptedAt: NOW })), 15 * 60 + ride(3));
    near(seconds(order('ACCEPTED', { acceptedAt: minutesAgo(5) })), 10 * 60 + ride(3));
  });

  it('ACCEPTED: a late kitchen never brings preparation below one minute', () => {
    near(seconds(order('ACCEPTED', { acceptedAt: minutesAgo(45) })), 4 * 60 + ride(3));
  });

  it('READY without a rider: finding one plus the ride', () => {
    near(seconds(order('READY')), 4 * 60 + ride(3));
  });

  it('READY with a rider: via the restaurant', () => {
    near(seconds(order('READY', { riderId: 'r' }), offsetPoint(PICKUP, 2, 180)), ride(2) + 60 + ride(3));
  });

  it('PICKED_UP: straight to the door', () => {
    near(seconds(order('PICKED_UP', { riderId: 'r' }), offsetPoint(DROP, 1, 90)), ride(1) + 60);
  });

  it('assumes the restaurant when the rider position is unknown', () => {
    near(seconds(order('READY', { riderId: 'r' })), 60 + ride(3));
    near(seconds(order('PICKED_UP', { riderId: 'r' })), 60 + ride(3));
  });

  it.each(['DELIVERED', 'CANCELLED'] as const)('%s: no ETA', (status) => {
    expect(computeEta(order(status, { riderId: 'r' }), PICKUP, NOW)).toBeNull();
  });

  it('falls with every step towards the customer', () => {
    const steps = [3, 2.5, 2, 1.5, 1, 0.5, 0].map((km) =>
      seconds(order('PICKED_UP', { riderId: 'r' }), offsetPoint(DROP, km, 225)),
    );
    for (let i = 1; i < steps.length; i++) expect(steps[i]).toBeLessThan(steps[i - 1]!);
  });

  it('falls as the rider approaches the restaurant', () => {
    const o = order('READY', { riderId: 'r' });
    expect(seconds(o, offsetPoint(PICKUP, 1, 0))).toBeLessThan(seconds(o, offsetPoint(PICKUP, 4, 0)));
  });

  it('is sensible for 2 to 5 km', () => {
    const minutes = (km: number) =>
      computeEta(order('PICKED_UP', { riderId: 'r' }), offsetPoint(DROP, km, 10), NOW)!.eta_minutes;
    expect(minutes(2)).toBe(9);
    expect(minutes(5)).toBe(20);
  });

  it('rounds minutes up, never below one, and agrees with eta_at', () => {
    const atTheDoor = computeEta(order('PICKED_UP', { riderId: 'r' }), DROP, NOW)!;
    expect(atTheDoor).toEqual({ eta_seconds: 60, eta_minutes: 1, eta_at: '2026-01-10T12:01:00.000Z' });

    const eta = computeEta(order('READY'), null, NOW)!;
    expect(eta.eta_minutes).toBe(Math.ceil(eta.eta_seconds / 60));
    expect(Date.parse(eta.eta_at) - NOW.getTime()).toBe(eta.eta_seconds * 1000);
  });
});
