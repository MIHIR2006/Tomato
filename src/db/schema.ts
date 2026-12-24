import { sql } from 'drizzle-orm';
import {
  bigserial,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const PAYMENT_STATUSES = ['PENDING', 'PAID', 'FAILED', 'REFUND_PENDING'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const OFFER_STATUSES = ['PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED'] as const;
export type OfferStatus = (typeof OFFER_STATUSES)[number];

export type OrderItem = { name: string; quantity: number; price: number };

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  role: text('role').$type<Role>().notNull(),
  name: text('name').notNull(),
  email: text('email').unique(),
  passwordHash: text('password_hash'),
  // Restaurant: pickup point. Customer: default drop point.
  lat: doublePrecision('lat'),
  lng: doublePrecision('lng'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

/**
 * Load counters live in one row per rider so a single conditional UPDATE can
 * claim a slot. The CHECK makes going over capacity impossible, whatever the
 * application code does.
 */
export const riders = pgTable(
  'riders',
  {
    id: uuid('id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    capacity: integer('capacity').notNull().default(2),
    activeOrders: integer('active_orders').notNull().default(0),
    pendingOffers: integer('pending_offers').notNull().default(0),
  },
  (t) => [
    check('riders_capacity_positive', sql`${t.capacity} > 0`),
    check('riders_load_non_negative', sql`${t.activeOrders} >= 0 AND ${t.pendingOffers} >= 0`),
    check('riders_load_within_capacity', sql`${t.activeOrders} + ${t.pendingOffers} <= ${t.capacity}`),
  ],
);

export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    customerId: uuid('customer_id').notNull().references(() => users.id),
    restaurantId: uuid('restaurant_id').notNull().references(() => users.id),
    riderId: uuid('rider_id').references(() => riders.id),
    status: text('status').$type<OrderStatus>().notNull().default('PLACED'),
    paymentStatus: text('payment_status').$type<PaymentStatus>().notNull().default('PENDING'),
    items: jsonb('items').$type<OrderItem[]>().notNull(),
    total: numeric('total', { precision: 12, scale: 2, mode: 'number' }).notNull(),
    pickupLat: doublePrecision('pickup_lat').notNull(),
    pickupLng: doublePrecision('pickup_lng').notNull(),
    dropLat: doublePrecision('drop_lat').notNull(),
    dropLng: doublePrecision('drop_lng').notNull(),
    dropAddress: text('drop_address'),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    promisedAt: ts('promised_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    acceptedAt: ts('accepted_at'),
    restaurantAckAt: ts('restaurant_ack_at'),
    readyAt: ts('ready_at'),
    assignedAt: ts('assigned_at'),
    pickedUpAt: ts('picked_up_at'),
    deliveredAt: ts('delivered_at'),
    cancelledAt: ts('cancelled_at'),
    cancelReason: text('cancel_reason'),
    // Dispatch bookkeeping. A round is one pass over the riders in range.
    dispatchRound: integer('dispatch_round').notNull().default(0),
    dispatchAttempts: integer('dispatch_attempts').notNull().default(0),
    nextDispatchAt: ts('next_dispatch_at'),
    batchId: uuid('batch_id'),
  },
  (t) => [
    uniqueIndex('orders_idempotency_uq').on(t.customerId, t.idempotencyKey),
    index('orders_waiting_idx')
      .on(t.nextDispatchAt)
      .where(sql`${t.status} = 'READY' AND ${t.riderId} IS NULL`),
    index('orders_rider_active_idx')
      .on(t.riderId)
      .where(sql`${t.status} IN ('READY', 'PICKED_UP')`),
    index('orders_customer_idx').on(t.customerId, t.createdAt),
    index('orders_restaurant_idx').on(t.restaurantId, t.createdAt),
    check(
      'orders_status_valid',
      sql`${t.status} IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')`,
    ),
    check('orders_carried_has_rider', sql`${t.status} NOT IN ('PICKED_UP','DELIVERED') OR ${t.riderId} IS NOT NULL`),
    check(
      'orders_accept_needs_payment',
      sql`${t.status} NOT IN ('ACCEPTED','READY','PICKED_UP','DELIVERED') OR ${t.paymentStatus} = 'PAID'`,
    ),
  ],
);

export const offers = pgTable(
  'offers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id').notNull().references(() => orders.id),
    riderId: uuid('rider_id').notNull().references(() => riders.id),
    status: text('status').$type<OfferStatus>().notNull().default('PENDING'),
    round: integer('round').notNull().default(0),
    distanceKm: doublePrecision('distance_km').notNull(),
    // Why this rider was picked, e.g. {"batched_with": "...", "surge": 1.4}
    reason: jsonb('reason').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: ts('created_at').notNull().defaultNow(),
    expiresAt: ts('expires_at').notNull(),
    respondedAt: ts('responded_at'),
  },
  (t) => [
    // The two rules that make double assignment impossible at the database level.
    uniqueIndex('offers_one_pending_per_order').on(t.orderId).where(sql`${t.status} = 'PENDING'`),
    uniqueIndex('offers_one_accepted_per_order').on(t.orderId).where(sql`${t.status} = 'ACCEPTED'`),
    index('offers_rider_pending_idx').on(t.riderId).where(sql`${t.status} = 'PENDING'`),
    index('offers_pending_expiry_idx').on(t.expiresAt).where(sql`${t.status} = 'PENDING'`),
    index('offers_order_idx').on(t.orderId, t.round),
  ],
);

export const orderEvents = pgTable(
  'order_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orderId: uuid('order_id').notNull().references(() => orders.id),
    // STATUS_CHANGED | RESTAURANT_ACKNOWLEDGED | PAYMENT_SUCCEEDED | OFFER_SENT |
    // OFFER_ACCEPTED | OFFER_REJECTED | OFFER_EXPIRED | NO_RIDER_FOUND
    type: text('type').notNull(),
    fromStatus: text('from_status').$type<OrderStatus>(),
    toStatus: text('to_status').$type<OrderStatus>(),
    actorRole: text('actor_role').notNull().default('system'),
    actorId: uuid('actor_id'),
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [
    index('order_events_order_idx').on(t.orderId, t.id),
    index('order_events_ready_at_idx').on(t.at).where(sql`${t.toStatus} = 'READY'`),
  ],
);

export const paymentEvents = pgTable('payment_events', {
  // Provider event id: the primary key is what makes processing idempotent.
  id: text('id').primaryKey(),
  orderId: uuid('order_id').references(() => orders.id),
  type: text('type').notNull(),
  amount: numeric('amount', { precision: 12, scale: 2, mode: 'number' }),
  receivedAt: ts('received_at').notNull().defaultNow(),
});

export type UserRow = typeof users.$inferSelect;
export type RiderRow = typeof riders.$inferSelect;
export type OrderRow = typeof orders.$inferSelect;
export type OfferRow = typeof offers.$inferSelect;
export type OrderEventRow = typeof orderEvents.$inferSelect;
