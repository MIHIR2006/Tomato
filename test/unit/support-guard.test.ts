import { describe, expect, it } from 'vitest';
import { ORDER_STATUSES, type OrderRow } from '../../src/db/schema.ts';
import { classifyDelay, type DelayReport } from '../../src/modules/support/delay.ts';
import { guardAnswer } from '../../src/modules/support/guard.ts';
import { templateAnswer } from '../../src/modules/support/template.ts';
import type { OrderFacts } from '../../src/modules/support/tools.ts';

describe('guardAnswer', () => {
  it.each([
    ['READY', 'Your order is READY. It is not yet delivered.'],
    ['READY', 'Your order is READY and will be delivered in 10 minutes.'],
    ['READY', 'It is READY, waiting to be picked up by the rider, who is on the way to the restaurant.'],
    ['ACCEPTED', 'Status ACCEPTED: the kitchen is preparing it. It has not been picked up.'],
    ['ACCEPTED', "ACCEPTED. It will be on its way once it is ready; it hasn't left the restaurant."],
    ['PICKED_UP', 'PICKED_UP: your food was ready, the rider picked it up and is on the way to you.'],
    ['DELIVERED', 'Your order is DELIVERED. The rider picked it up earlier.'],
    ['CANCELLED', 'Your order is CANCELLED, so it will not be delivered.'],
  ] as const)('accepts for %s: %s', (status, answer) => {
    expect(guardAnswer(answer, status)).toBe(true);
  });

  it.each([
    ['ACCEPTED', 'Your order is being prepared.'],
    ['ACCEPTED', 'ACCEPTED. Good news, your order has been delivered.'],
    ['ACCEPTED', 'ACCEPTED. It was picked up.'],
    ['ACCEPTED', 'ACCEPTED. Your order is on its way.'],
    ['ACCEPTED', 'ACCEPTED. It was cancelled.'],
    ['ACCEPTED', 'ACCEPTED. The food is ready.'],
    ['ACCEPTED', 'ACCEPTED, or rather DELIVERED.'],
    ['ACCEPTED', 'ACCEPTED. Do not worry, your order has been delivered.'],
    ['ACCEPTED', 'ACCEPTED. It should have been delivered by now.'],
    ['ACCEPTED', 'ACCEPTED. Not to worry, it arrived.'],
    ['READY', 'READY. The rider is on the way.'],
    ['PICKED_UP', 'PICKED_UP. It is at your door.'],
    ['DELIVERED', 'DELIVERED. It is still on its way.'],
  ] as const)('rejects for %s: %s', (status, answer) => {
    expect(guardAnswer(answer, status)).toBe(false);
  });

  it('rejects "on time" for a late order', () => {
    expect(guardAnswer('ACCEPTED and on time.', 'ACCEPTED', true)).toBe(false);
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
            const facts = { status, delay, rider_assigned: riderId !== null, payment_status: 'PENDING', eta_minutes: 5 } as OrderFacts;
            const answer = templateAnswer('why is it late?', facts);
            expect(guardAnswer(answer, status, delay.is_late), answer).toBe(true);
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
              order_id: 'o',
              status,
              payment_status: 'PENDING',
              rider_assigned,
              eta_minutes: 12,
              eta_at: null,
              delay: { is_late, reason, minutes_late: 4, explanation: 'Everything is moving as expected.' },
            } as OrderFacts;
            const answer = templateAnswer('where is my order?', facts);
            expect(guardAnswer(answer, status, is_late), answer).toBe(true);
          }
        }
      }
    }
  });
});
