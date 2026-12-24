import type { OrderEventRow, OrderRow } from '../../db/schema.ts';
import { haversineKm, type Point } from '../../lib/geo.ts';

export const DELAY_REASONS = [
  'ON_TIME',
  'PAYMENT_PENDING',
  'KITCHEN_DELAY',
  'NO_RIDER_AVAILABLE',
  'RIDER_NOT_RESPONDING',
  'RIDER_DELAY_TO_RESTAURANT',
  'RIDER_OFFLINE',
  'DELIVERY_IN_TRAFFIC',
  'CANCELLED',
] as const;
export type DelayReason = (typeof DELAY_REASONS)[number];

export type DelayReport = {
  is_late: boolean;
  reason: DelayReason;
  minutes_late: number;
  explanation: string;
  evidence: {
    kitchen_minutes: number | null;
    rider_search_minutes: number | null;
    pickup_minutes: number | null;
    delivery_minutes: number | null;
    riders_not_responding: number;
    no_rider_found: boolean;
    rider_online: boolean | null;
  };
};

export type DelayInput = {
  order: OrderRow;
  events: Pick<OrderEventRow, 'type'>[];
  /** null: the rider never pinged. undefined: not known. */
  rider: (Point & { online: boolean }) | null | undefined;
  now: Date;
  etaAt?: Date | null;
  prepMinutes?: number;
};

// How long each stage normally takes before it counts as a delay.
const RIDER_SEARCH_MINUTES = 2;
const PICKUP_MINUTES = 10;
const MINUTES_PER_KM = 4;
const DELIVERY_SLACK_MINUTES = 8;

const minutes = (from: Date | null, to: Date) => (from ? Math.max(0, Math.round((to.getTime() - from.getTime()) / 60_000)) : null);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function classifyDelay({ order, events, rider, now, etaAt, prepMinutes = 12 }: DelayInput): DelayReport {
  const done = order.status === 'DELIVERED';
  const end = order.deliveredAt ?? now;
  const projected = done || !etaAt || etaAt < now ? end : etaAt;
  const overMs = order.promisedAt && order.status !== 'CANCELLED' ? projected.getTime() - order.promisedAt.getTime() : 0;
  const isLate = overMs > 0;

  const evidence: DelayReport['evidence'] = {
    kitchen_minutes: minutes(order.acceptedAt, order.readyAt ?? end),
    rider_search_minutes: order.readyAt ? minutes(order.readyAt, order.assignedAt ?? end) : null,
    pickup_minutes: order.assignedAt ? minutes(order.assignedAt, order.pickedUpAt ?? end) : null,
    delivery_minutes: order.pickedUpAt ? minutes(order.pickedUpAt, end) : null,
    riders_not_responding: events.filter((e) => e.type === 'OFFER_EXPIRED' || e.type === 'OFFER_REJECTED').length,
    no_rider_found: events.some((e) => e.type === 'NO_RIDER_FOUND'),
    rider_online: order.riderId && rider !== undefined ? (rider?.online ?? false) : null,
  };

  const expectedDelivery =
    Math.ceil(haversineKm({ lat: order.pickupLat, lng: order.pickupLng }, { lat: order.dropLat, lng: order.dropLng }) * MINUTES_PER_KM) +
    DELIVERY_SLACK_MINUTES;
  const searchReason: DelayReason = evidence.riders_not_responding > 0 ? 'RIDER_NOT_RESPONDING' : 'NO_RIDER_AVAILABLE';
  // Minutes each stage ran over its normal time.
  const over: [DelayReason, number][] = [
    ['KITCHEN_DELAY', (evidence.kitchen_minutes ?? 0) - prepMinutes],
    [searchReason, (evidence.rider_search_minutes ?? 0) - RIDER_SEARCH_MINUTES],
    ['RIDER_DELAY_TO_RESTAURANT', (evidence.pickup_minutes ?? 0) - PICKUP_MINUTES],
    ['DELIVERY_IN_TRAFFIC', order.pickedUpAt ? (evidence.delivery_minutes ?? 0) - expectedDelivery : 0],
  ];
  const worst = over.filter(([, m]) => m > 0).sort((a, b) => b[1] - a[1])[0]?.[0];

  const reason = ((): DelayReason => {
    switch (order.status) {
      case 'CANCELLED':
        return 'CANCELLED';
      case 'PLACED':
        return order.paymentStatus === 'PAID' ? (isLate ? 'KITCHEN_DELAY' : 'ON_TIME') : 'PAYMENT_PENDING';
      case 'ACCEPTED':
        return isLate || worst ? 'KITCHEN_DELAY' : 'ON_TIME';
      case 'READY':
        if (order.riderId) {
          if (evidence.rider_online === false) return 'RIDER_OFFLINE';
          return worst ?? (isLate ? 'RIDER_DELAY_TO_RESTAURANT' : 'ON_TIME');
        }
        if (evidence.riders_not_responding > 0) return 'RIDER_NOT_RESPONDING';
        if (evidence.no_rider_found) return 'NO_RIDER_AVAILABLE';
        return worst ?? (isLate ? 'NO_RIDER_AVAILABLE' : 'ON_TIME');
      case 'PICKED_UP':
        if (evidence.rider_online === false) return 'RIDER_OFFLINE';
        if (isLate) return worst ?? 'DELIVERY_IN_TRAFFIC';
        return worst === 'DELIVERY_IN_TRAFFIC' ? worst : 'ON_TIME';
      case 'DELIVERED':
        return isLate ? (worst ?? 'DELIVERY_IN_TRAFFIC') : 'ON_TIME';
    }
  })();

  return {
    is_late: isLate,
    reason,
    minutes_late: isLate ? Math.ceil(overMs / 60_000) : 0,
    explanation: explain(reason, evidence, prepMinutes),
    evidence,
  };
}

/** Plain words only: no status names, so the text is safe inside any answer. */
function explain(reason: DelayReason, e: DelayReport['evidence'], prepMinutes: number): string {
  const waiting = e.rider_search_minutes ?? 0;
  switch (reason) {
    case 'ON_TIME':
      return 'Everything is moving as expected.';
    case 'PAYMENT_PENDING':
      return 'We have not received your payment, so the restaurant cannot start yet.';
    case 'KITCHEN_DELAY':
      return e.kitchen_minutes === null
        ? 'The restaurant has not started as quickly as expected.'
        : `The kitchen has taken ${plural(e.kitchen_minutes, 'minute')} on your food; we usually allow ${prepMinutes}.`;
    case 'NO_RIDER_AVAILABLE':
      return `No free rider has been found nearby; the search has lasted ${plural(waiting, 'minute')}.`;
    case 'RIDER_NOT_RESPONDING':
      return `${plural(e.riders_not_responding, 'rider')} did not take the offer; finding one has lasted ${plural(waiting, 'minute')}.`;
    case 'RIDER_DELAY_TO_RESTAURANT':
      return `The rider has taken ${plural(e.pickup_minutes ?? 0, 'minute')} to reach the restaurant and collect the food.`;
    case 'RIDER_OFFLINE':
      return 'We have lost the live signal from your rider, so progress cannot be confirmed right now.';
    case 'DELIVERY_IN_TRAFFIC':
      return `The trip to you has taken ${plural(e.delivery_minutes ?? 0, 'minute')}, longer than expected, most likely because of traffic.`;
    case 'CANCELLED':
      return 'The order was stopped, so there is no delivery to wait for.';
  }
}
