import type { OrderRow, OrderStatus, Role } from '../../db/schema.ts';
import { conflict, forbidden } from '../../lib/errors.ts';

/** `system` is the payment webhook; it never comes from a token. */
export type OrderActor = { id: string; role: Role } | { id: null; role: 'system' };

type OrderFacts = Pick<OrderRow, 'status' | 'paymentStatus' | 'customerId' | 'restaurantId' | 'riderId'>;

/** The whole state machine: from, to, and who may make the move. Anything absent is illegal. */
export const TRANSITIONS: Record<OrderStatus, Partial<Record<OrderStatus, readonly OrderActor['role'][]>>> = {
  PLACED: {
    ACCEPTED: ['system', 'restaurant', 'admin'],
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  ACCEPTED: {
    READY: ['restaurant', 'admin'],
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  READY: {
    PICKED_UP: ['rider', 'admin'],
    CANCELLED: ['restaurant', 'admin'],
  },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

export function isParty(order: OrderFacts, actor: OrderActor): boolean {
  switch (actor.role) {
    case 'admin':
    case 'system':
      return true;
    case 'customer':
      return order.customerId === actor.id;
    case 'restaurant':
      return order.restaurantId === actor.id;
    case 'rider':
      return order.riderId === actor.id;
  }
}

/**
 * Throws the error the caller should see, or says what to do: `move` the order,
 * or only `acknowledge` it (a restaurant confirming an order that payment has
 * already accepted).
 */
export function checkTransition(order: OrderFacts, to: OrderStatus, actor: OrderActor): 'move' | 'acknowledge' {
  const from = order.status;
  if (!isParty(order, actor)) throw forbidden('You are not a party to this order');

  if (from === 'ACCEPTED' && to === 'ACCEPTED' && actor.role === 'restaurant') return 'acknowledge';

  const roles = TRANSITIONS[from][to];
  if (!roles) {
    throw conflict('ILLEGAL_TRANSITION', `An order cannot go from ${from} to ${to}`, {
      from,
      to,
      allowed: Object.keys(TRANSITIONS[from]),
    });
  }
  if (!roles.includes(actor.role)) throw forbidden(`A ${actor.role} may not move an order from ${from} to ${to}`);

  if (to === 'ACCEPTED' && order.paymentStatus !== 'PAID') {
    throw conflict('PAYMENT_REQUIRED', 'The order can be accepted only after payment succeeds');
  }
  if (to === 'PICKED_UP' && !order.riderId) {
    throw conflict('NO_RIDER_ASSIGNED', 'No rider has accepted this order yet');
  }
  return 'move';
}
