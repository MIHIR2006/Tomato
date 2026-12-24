import { describe, expect, it } from 'vitest';
import type { OrderRow } from '../../src/db/schema.ts';
import { classifyDelay, type DelayInput } from '../../src/modules/support/delay.ts';

const now = new Date('2026-12-24T12:00:00Z');
const ago = (min: number) => new Date(now.getTime() - min * 60_000);
const online = { lat: 12.97, lng: 77.59, online: true };

function order(o: Partial<OrderRow>): OrderRow {
  return {
    status: 'ACCEPTED',
    paymentStatus: 'PAID',
    riderId: null,
    pickupLat: 12.9716,
    pickupLng: 77.5946,
    dropLat: 12.985,
    dropLng: 77.6,
    promisedAt: ago(-30),
    acceptedAt: null,
    readyAt: null,
    assignedAt: null,
    pickedUpAt: null,
    deliveredAt: null,
    ...o,
  } as OrderRow;
}

const run = (o: Partial<OrderRow>, extra: Partial<DelayInput> = {}) =>
  classifyDelay({ order: order(o), events: [], rider: online, now, ...extra });

describe('classifyDelay', () => {
  it('ON_TIME', () => {
    expect(run({ acceptedAt: ago(5) })).toMatchObject({ reason: 'ON_TIME', is_late: false, minutes_late: 0 });
  });

  it('PAYMENT_PENDING', () => {
    expect(run({ status: 'PLACED', paymentStatus: 'PENDING', promisedAt: null }).reason).toBe('PAYMENT_PENDING');
  });

  it('KITCHEN_DELAY with the minutes as evidence', () => {
    const r = run({ acceptedAt: ago(40), promisedAt: ago(5) });
    expect(r).toMatchObject({ reason: 'KITCHEN_DELAY', is_late: true, minutes_late: 5 });
    expect(r.explanation).toContain('40 minutes');
  });

  it('NO_RIDER_AVAILABLE', () => {
    const r = run({ status: 'READY', acceptedAt: ago(15), readyAt: ago(6) }, { events: [{ type: 'NO_RIDER_FOUND' }] });
    expect(r.reason).toBe('NO_RIDER_AVAILABLE');
  });

  it('RIDER_NOT_RESPONDING counts expired and rejected offers', () => {
    const r = run(
      { status: 'READY', acceptedAt: ago(15), readyAt: ago(3) },
      { events: [{ type: 'OFFER_EXPIRED' }, { type: 'OFFER_REJECTED' }] },
    );
    expect(r.reason).toBe('RIDER_NOT_RESPONDING');
    expect(r.explanation).toContain('2 riders');
  });

  it('RIDER_DELAY_TO_RESTAURANT', () => {
    const r = run({ status: 'READY', riderId: 'r', acceptedAt: ago(30), readyAt: ago(20), assignedAt: ago(19) });
    expect(r.reason).toBe('RIDER_DELAY_TO_RESTAURANT');
  });

  it('RIDER_OFFLINE, but not when the position is merely unknown', () => {
    const o: Partial<OrderRow> = { status: 'PICKED_UP', riderId: 'r', acceptedAt: ago(10), pickedUpAt: ago(2) };
    expect(run(o, { rider: { ...online, online: false } }).reason).toBe('RIDER_OFFLINE');
    expect(run(o, { rider: null }).reason).toBe('RIDER_OFFLINE');
    expect(run(o, { rider: undefined }).reason).toBe('ON_TIME');
  });

  it('DELIVERY_IN_TRAFFIC', () => {
    const r = run({ status: 'PICKED_UP', riderId: 'r', pickedUpAt: ago(45), promisedAt: ago(1) });
    expect(r.reason).toBe('DELIVERY_IN_TRAFFIC');
  });

  it('CANCELLED is never late', () => {
    expect(run({ status: 'CANCELLED', promisedAt: ago(60) })).toMatchObject({ reason: 'CANCELLED', is_late: false });
  });

  it('a future ETA past the promise is late', () => {
    const r = run({ acceptedAt: ago(5), promisedAt: ago(-10) }, { etaAt: ago(-25) });
    expect(r).toMatchObject({ is_late: true, minutes_late: 15 });
  });

  it('a delivered order is judged on when it arrived', () => {
    const base: Partial<OrderRow> = { status: 'DELIVERED', riderId: 'r', acceptedAt: ago(90), readyAt: ago(50), assignedAt: ago(49), pickedUpAt: ago(45), deliveredAt: ago(30) };
    expect(run({ ...base, promisedAt: ago(20) }).reason).toBe('ON_TIME');
    expect(run({ ...base, promisedAt: ago(40) })).toMatchObject({ reason: 'KITCHEN_DELAY', minutes_late: 10 });
  });
});
