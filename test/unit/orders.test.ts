import { describe, expect, it } from 'vitest';
import { ORDER_STATUSES, type OrderStatus } from '../../src/db/schema.ts';
import { AppError } from '../../src/lib/errors.ts';
import { ChangeStatusBody, CreateOrderBody, ListOrdersQuery } from '../../src/modules/orders/input.ts';
import { checkTransition, type OrderActor } from '../../src/modules/orders/machine.ts';

const ids = { customer: 'c1', restaurant: 'r1', rider: 'd1', admin: 'a1' };
const ACTORS: OrderActor[] = [
  { id: ids.customer, role: 'customer' },
  { id: ids.restaurant, role: 'restaurant' },
  { id: ids.rider, role: 'rider' },
  { id: ids.admin, role: 'admin' },
  { id: null, role: 'system' },
];

const order = (status: OrderStatus, overrides: Partial<Parameters<typeof checkTransition>[0]> = {}) => ({
  status,
  paymentStatus: 'PAID' as const,
  customerId: ids.customer,
  restaurantId: ids.restaurant,
  riderId: ids.rider,
  ...overrides,
});

const outcome = (...args: Parameters<typeof checkTransition>) => {
  try {
    return checkTransition(...args);
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    return `${err.statusCode} ${err.code}`;
  }
};

// Written out by hand from docs/DESIGN.md, not derived from the code under test.
const LEGAL: Record<string, string[]> = {
  'PLACED>ACCEPTED': ['system', 'restaurant', 'admin'],
  'PLACED>CANCELLED': ['customer', 'restaurant', 'admin'],
  'ACCEPTED>READY': ['restaurant', 'admin'],
  'ACCEPTED>CANCELLED': ['customer', 'restaurant', 'admin'],
  'READY>PICKED_UP': ['rider', 'admin'],
  'READY>CANCELLED': ['restaurant', 'admin'],
  'PICKED_UP>DELIVERED': ['rider', 'admin'],
};

describe('order state machine', () => {
  for (const from of ORDER_STATUSES) {
    for (const to of ORDER_STATUSES) {
      for (const actor of ACTORS) {
        const roles = LEGAL[`${from}>${to}`];
        const acknowledges = from === 'ACCEPTED' && to === 'ACCEPTED' && actor.role === 'restaurant';
        const expected = acknowledges
          ? 'acknowledge'
          : !roles
            ? '409 ILLEGAL_TRANSITION'
            : roles.includes(actor.role)
              ? 'move'
              : '403 FORBIDDEN';
        it(`${from} -> ${to} by ${actor.role}: ${expected}`, () => {
          expect(outcome(order(from), to, actor)).toBe(expected);
        });
      }
    }
  }

  it('refuses strangers of every role before looking at the move', () => {
    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        for (const role of ['customer', 'restaurant', 'rider'] as const) {
          expect(outcome(order(from), to, { id: 'stranger', role })).toBe('403 FORBIDDEN');
        }
      }
    }
  });

  it('refuses a rider on an order that has no rider', () => {
    expect(outcome(order('READY', { riderId: null }), 'PICKED_UP', { id: ids.rider, role: 'rider' })).toBe('403 FORBIDDEN');
  });

  it('needs payment before ACCEPTED, but checks legality and role first', () => {
    const unpaid = { paymentStatus: 'PENDING' as const };
    const restaurant: OrderActor = { id: ids.restaurant, role: 'restaurant' };
    expect(outcome(order('PLACED', unpaid), 'ACCEPTED', restaurant)).toBe('409 PAYMENT_REQUIRED');
    expect(outcome(order('PLACED', { paymentStatus: 'FAILED' }), 'ACCEPTED', restaurant)).toBe('409 PAYMENT_REQUIRED');
    expect(outcome(order('PLACED', unpaid), 'READY', restaurant)).toBe('409 ILLEGAL_TRANSITION');
    expect(outcome(order('PLACED', unpaid), 'ACCEPTED', { id: ids.customer, role: 'customer' })).toBe('403 FORBIDDEN');
    expect(outcome(order('PLACED', unpaid), 'CANCELLED', restaurant)).toBe('move');
  });

  it('needs a rider before PICKED_UP, even for admin', () => {
    expect(outcome(order('READY', { riderId: null }), 'PICKED_UP', { id: ids.admin, role: 'admin' })).toBe('409 NO_RIDER_ASSIGNED');
  });

  it('tells the caller what would have been legal', () => {
    let details: unknown;
    try {
      checkTransition(order('ACCEPTED'), 'DELIVERED', { id: ids.admin, role: 'admin' });
    } catch (err) {
      details = (err as AppError).details;
    }
    expect(details).toEqual({ from: 'ACCEPTED', to: 'DELIVERED', allowed: ['READY', 'CANCELLED'] });
  });
});

describe('create order body', () => {
  const restaurant_id = '3f0e8a52-6c1b-4d0e-9a55-0d9b1c1f7a10';
  const item = { name: 'Dosa', quantity: 2, price: 80.5 };
  const valid = { restaurant_id, items: [item], dropoff: { lat: 12.9, lng: 77.6 } };

  it('keeps the canonical form as it is', () => {
    expect(CreateOrderBody.parse(valid)).toEqual(valid);
  });

  it.each([
    ['restaurantId', { restaurantId: restaurant_id, items: [item], dropoff: valid.dropoff }],
    ['qty', { ...valid, items: [{ name: 'Dosa', qty: 2, price: 80.5 }] }],
    ['unit_price', { ...valid, items: [{ name: 'Dosa', quantity: 2, unit_price: 80.5 }] }],
    ['item_id', { ...valid, items: [{ item_id: 'Dosa', quantity: 2, price: 80.5 }] }],
    ['id', { ...valid, items: [{ id: 'Dosa', quantity: 2, price: 80.5 }] }],
    ['menu_item_id', { ...valid, items: [{ menu_item_id: 'Dosa', quantity: 2, price: 80.5 }] }],
    ['drop', { restaurant_id, items: [item], drop: { lat: 12.9, lng: 77.6 } }],
    ['delivery_location', { restaurant_id, items: [item], delivery_location: { lat: 12.9, lon: 77.6 } }],
    ['delivery_address', { restaurant_id, items: [item], delivery_address: { latitude: 12.9, longitude: 77.6 } }],
    ['location', { restaurant_id, items: [item], location: { lat: 12.9, lng: 77.6 } }],
  ])('accepts the alias %s', (_name, body) => {
    expect(CreateOrderBody.parse(body)).toEqual(valid);
  });

  it('fills in quantity and price, and takes a numeric item id as the name', () => {
    expect(CreateOrderBody.parse({ restaurant_id, items: [{ item_id: 7 }] }).items).toEqual([
      { name: '7', quantity: 1, price: 100 },
    ]);
  });

  it('takes a plain text delivery_address next to a drop point or alone', () => {
    const both = CreateOrderBody.parse({ ...valid, delivery_address: '12 MG Road' });
    expect(both).toMatchObject({ dropoff: { lat: 12.9, lng: 77.6 }, delivery_address: '12 MG Road' });
    const alone = CreateOrderBody.parse({ restaurant_id, items: [item], delivery_address: '12 MG Road' });
    expect(alone.dropoff).toBeUndefined();
  });

  const withItem = (over: object) => ({ ...valid, items: [{ ...item, ...over }] });
  it.each<[string, unknown]>([
    ['no body', null],
    ['an array', []],
    ['no restaurant', { items: [item] }],
    ['a restaurant that is not a uuid', { ...valid, restaurant_id: 'abc' }],
    ['no items', { restaurant_id, dropoff: valid.dropoff }],
    ['an empty item list', { ...valid, items: [] }],
    ['51 items', { ...valid, items: Array(51).fill(item) }],
    ['an item that is a string', { ...valid, items: ['Dosa'] }],
    ['an item without a name', { ...valid, items: [{ quantity: 1, price: 5 }] }],
    ['an empty name', withItem({ name: '  ' })],
    ['a numeric name', withItem({ name: 5 })],
    ['a NUL in the name', withItem({ name: 'a\0b' })],
    ['a lone surrogate in the name', withItem({ name: '\ud800' })],
    ['quantity 0', withItem({ quantity: 0 })],
    ['quantity -1', withItem({ quantity: -1 })],
    ['quantity 51', withItem({ quantity: 51 })],
    ['quantity 1.5', withItem({ quantity: 1.5 })],
    ['quantity as text', withItem({ quantity: '2' })],
    ['quantity null', withItem({ quantity: null })],
    ['a negative price', withItem({ price: -1 })],
    ['a price above the limit', withItem({ price: 100_001 })],
    ['a price with 3 decimals', withItem({ price: 1.005 })],
    ['a price as text', withItem({ price: '80' })],
    ['an infinite price', withItem({ price: Infinity })],
    ['a dropoff without lng', { ...valid, dropoff: { lat: 1 } }],
    ['a dropoff out of range', { ...valid, dropoff: { lat: 91, lng: 0 } }],
    ['a dropoff as text', { ...valid, dropoff: 'here' }],
  ])('rejects %s', (_name, body) => {
    expect(CreateOrderBody.safeParse(body).success).toBe(false);
  });
});

describe('status and list input', () => {
  it('ignores case and accepts CANCELED', () => {
    expect(ChangeStatusBody.parse({ status: 'ready' }).status).toBe('READY');
    expect(ChangeStatusBody.parse({ status: 'Canceled' }).status).toBe('CANCELLED');
    expect(ChangeStatusBody.safeParse({ status: 'COOKING' }).success).toBe(false);
    expect(ChangeStatusBody.safeParse({}).success).toBe(false);
  });

  it('limits the list', () => {
    expect(ListOrdersQuery.parse({})).toEqual({ limit: 20 });
    expect(ListOrdersQuery.parse({ status: 'placed', limit: '100' })).toEqual({ status: 'PLACED', limit: 100 });
    expect(ListOrdersQuery.safeParse({ limit: '101' }).success).toBe(false);
    expect(ListOrdersQuery.safeParse({ limit: '0' }).success).toBe(false);
  });
});
