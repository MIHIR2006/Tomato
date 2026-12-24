import { z } from 'zod';
import { ORDER_STATUSES, PAYMENT_STATUSES, type OrderRow } from '../../db/schema.ts';

export const OrderJson = z.object({
  id: z.string(),
  status: z.enum(ORDER_STATUSES),
  payment_status: z.enum(PAYMENT_STATUSES),
  total: z.number(),
  items: z.array(z.object({ name: z.string(), quantity: z.number(), price: z.number() })),
  customer_id: z.string(),
  restaurant_id: z.string(),
  rider_id: z.string().nullable(),
  batch_id: z.string().nullable(),
  pickup: z.object({ lat: z.number(), lng: z.number() }),
  dropoff: z.object({ lat: z.number(), lng: z.number(), address: z.string().nullable() }),
  promised_at: z.string().nullable(),
  created_at: z.string(),
  accepted_at: z.string().nullable(),
  ready_at: z.string().nullable(),
  assigned_at: z.string().nullable(),
  picked_up_at: z.string().nullable(),
  delivered_at: z.string().nullable(),
  cancelled_at: z.string().nullable(),
  cancel_reason: z.string().nullable(),
});
export type OrderJson = z.infer<typeof OrderJson>;

const iso = (d: Date | null) => d?.toISOString() ?? null;

export function orderJson(o: OrderRow): OrderJson {
  return {
    id: o.id,
    status: o.status,
    payment_status: o.paymentStatus,
    total: o.total,
    items: o.items,
    customer_id: o.customerId,
    restaurant_id: o.restaurantId,
    rider_id: o.riderId,
    batch_id: o.batchId,
    pickup: { lat: o.pickupLat, lng: o.pickupLng },
    dropoff: { lat: o.dropLat, lng: o.dropLng, address: o.dropAddress },
    promised_at: iso(o.promisedAt),
    created_at: o.createdAt.toISOString(),
    accepted_at: iso(o.acceptedAt),
    ready_at: iso(o.readyAt),
    assigned_at: iso(o.assignedAt),
    picked_up_at: iso(o.pickedUpAt),
    delivered_at: iso(o.deliveredAt),
    cancelled_at: iso(o.cancelledAt),
    cancel_reason: o.cancelReason,
  };
}
