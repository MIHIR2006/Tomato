import { config } from '../../config.ts';
import type { OrderEventRow, OrderRow, OrderStatus } from '../../db/schema.ts';
import { getRiderLocation } from '../riders/location.ts';
import { computeEta } from '../tracking/eta.ts';
import { classifyDelay, type DelayReport } from './delay.ts';

export type OrderFacts = {
  order_id: string;
  status: OrderStatus;
  payment_status: string;
  rider_assigned: boolean;
  eta_minutes: number | null;
  eta_at: string | null;
  delay: DelayReport;
};

export async function gatherFacts(order: OrderRow, events: OrderEventRow[], now = new Date()): Promise<OrderFacts> {
  // A Redis failure means "unknown", which must not read as "rider offline".
  const rider = order.riderId ? await getRiderLocation(order.riderId).catch(() => undefined) : null;
  const eta = computeEta(order, rider ?? null, now);
  return {
    order_id: order.id,
    status: order.status,
    payment_status: order.paymentStatus,
    rider_assigned: order.riderId !== null,
    eta_minutes: eta?.eta_minutes ?? null,
    eta_at: eta?.eta_at ?? null,
    delay: classifyDelay({
      order,
      events,
      rider,
      now,
      etaAt: eta ? new Date(eta.eta_at) : null,
      prepMinutes: config.PREP_MINUTES,
    }),
  };
}

const NO_INPUT = { type: 'object' as const, properties: {}, additionalProperties: false };

export const TOOLS = [
  { name: 'get_order_status', description: 'Current status, payment, rider and ETA of the order being asked about.', input_schema: NO_INPUT },
  { name: 'get_delay_reason', description: 'Whether that order is late, the classified reason and the evidence.', input_schema: NO_INPUT },
];

/** Bound to one authorised order: whatever the model sends as input is ignored. */
export function runTool(name: string, facts: OrderFacts): unknown {
  const { delay, ...status } = facts;
  if (name === 'get_order_status') return status;
  if (name === 'get_delay_reason') return { order_id: facts.order_id, status: facts.status, ...delay };
  return null;
}
