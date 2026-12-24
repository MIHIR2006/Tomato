import { describe, expect, it } from 'vitest';
import { ORDER_STATUSES, type OrderRow, type OrderStatus } from '../../src/db/schema.ts';
import { classifyDelay, type DelayReport } from '../../src/modules/support/delay.ts';
import { guardAnswer } from '../../src/modules/support/guard.ts';
import { templateAnswer } from '../../src/modules/support/template.ts';
import type { OrderFacts } from '../../src/modules/support/tools.ts';

const ID = '3f2b8c1a-9d4e-4f6a-b7c2-1e5d8a9b0c34';
const factsFor = (status: OrderStatus, isLate = false): OrderFacts => ({
  order_id: ID,
  status,
  payment_status: 'PAID',
  rider_assigned: true,
  eta_minutes: 10,
  eta_at: null,
  delay: {
    is_late: isLate,
    reason: isLate ? 'KITCHEN_DELAY' : 'ON_TIME',
    minutes_late: isLate ? 4 : 0,
    explanation: 'We usually allow 12.',
    evidence: {
      kitchen_minutes: 16,
      rider_search_minutes: null,
      pickup_minutes: null,
      delivery_minutes: null,
      riders_not_responding: 2,
      no_rider_found: false,
      rider_online: true,
    },
  },
});

describe('guardAnswer', () => {
  it.each([
    ['READY', 'Your order is READY. It is not yet delivered.'],
    ['READY', 'Your order is READY and will be delivered in 10 minutes.'],
    ['READY', 'Your order is READY, waiting to be picked up by the rider, who is on the way to the restaurant.'],
    ['ACCEPTED', 'Your order is ACCEPTED: the kitchen is preparing it. It has not been picked up.'],
    ['ACCEPTED', "Your order is ACCEPTED. It will be on its way once it is ready; it hasn't left the restaurant."],
    ['ACCEPTED', `Your order is currently ACCEPTED (id ${ID}); the kitchen has taken 16 minutes and 2 riders did not respond.`],
    ['PICKED_UP', 'Your order is PICKED_UP: your food was ready, the rider picked it up and is on the way to you.'],
    ['DELIVERED', 'Your order is DELIVERED. The rider picked it up earlier.'],
    ['CANCELLED', 'Your order is CANCELLED, so it will not be delivered.'],
  ] as const)('accepts for %s: %s', (status, answer) => {
    expect(guardAnswer(answer, factsFor(status))).toBe(true);
  });

  it.each([
    'Good news, it has been delivered.',
    'It was picked up.',
    'It is on its way.',
    'It was cancelled.',
    'The food is ready.',
    'Or rather DELIVERED.',
    'Do not worry, it has been delivered.',
    'It should have been delivered by now.',
    'Not to worry, it arrived.',
    'It is not only delivered but enjoyed.',
    'Su pedido ha sido entregado.',
    'Votre commande est livrée.',
    'Ihre Bestellung wurde zugestellt.',
    'आपका ऑर्डर डिलीवर हो गया है।',
    'Aapka order pahunch gaya hai.',
    'It will arrive in 5 minutes.',
    'It will arrive in five minutes.',
    'It will arrive in an hour.',
    'You will get a refund.',
    'Here is a voucher for the trouble.',
    'We will add a discount.',
    'You are owed compensation.',
  ])('rejects for an ACCEPTED order: %s', (claim) => {
    expect(guardAnswer(`Your order is ACCEPTED. ${claim}`, factsFor('ACCEPTED'))).toBe(false);
  });

  it.each([
    ['ACCEPTED', 'ACCEPTED.'],
    ['ACCEPTED', 'Su pedido: ACCEPTED.'],
    ['READY', 'Your order is READY. The rider is on the way.'],
    ['PICKED_UP', 'Your order is PICKED_UP. It is at your door.'],
    ['DELIVERED', 'Your order is DELIVERED. It is still on its way.'],
  ] as const)('rejects for %s: %s', (status, answer) => {
    expect(guardAnswer(answer, factsFor(status))).toBe(false);
  });

  it('rejects "on time" for a late order', () => {
    expect(guardAnswer('Your order is ACCEPTED and on time.', factsFor('ACCEPTED', true))).toBe(false);
  });

  it('passes the template built from real explanations of badly delayed orders', () => {
    const now = new Date();
    const old = new Date(now.getTime() - 60 * 60_000);
    for (const status of ORDER_STATUSES) {
      for (const riderId of [null, 'r']) {
        for (const events of [[], [{ type: 'OFFER_EXPIRED' }]]) {
          for (const online of [false, true]) {
            const delay = classifyDelay({
              order: { status, riderId, paymentStatus: 'PENDING', pickupLat: 12.9, pickupLng: 77.5, dropLat: 12.91, dropLng: 77.5, promisedAt: old, acceptedAt: old, readyAt: old, assignedAt: riderId ? old : null, pickedUpAt: null, deliveredAt: null } as OrderRow,
              events,
              rider: { lat: 12.9, lng: 77.5, online },
              now,
            });
            const facts = { order_id: ID, status, delay, rider_assigned: riderId !== null, payment_status: 'PENDING', eta_minutes: 5 } as OrderFacts;
            const answer = templateAnswer('why is it late?', facts);
            expect(guardAnswer(answer, facts), answer).toBe(true);
          }
        }
      }
    }
  });

  it('every template answer passes its own guard', () => {
    const reasons: DelayReport['reason'][] = ['ON_TIME', 'PAYMENT_PENDING', 'KITCHEN_DELAY'];
    for (const status of ORDER_STATUSES) {
      for (const is_late of [false, true]) {
        for (const reason of reasons) {
          for (const rider_assigned of [false, true]) {
            const facts = {
              order_id: ID,
              status,
              payment_status: 'PENDING',
              rider_assigned,
              eta_minutes: 12,
              eta_at: null,
              delay: { is_late, reason, minutes_late: 4, explanation: 'Everything is moving as expected.', evidence: factsFor(status).delay.evidence },
            } as OrderFacts;
            const answer = templateAnswer('where is my order?', facts);
            expect(guardAnswer(answer, facts), answer).toBe(true);
          }
        }
      }
    }
  });
});
