import { createHmac, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { db } from '../src/db/client.ts';
import { orders, riders, users, type OrderRow, type OrderStatus, type Role } from '../src/db/schema.ts';
import { offsetPoint, type Point } from '../src/lib/geo.ts';

export const CENTRE: Point = { lat: 12.9716, lng: 77.5946 };

/** Direct inserts, so a module's tests do not depend on other modules' routes. */
export async function seedUser(role: Role, at: Point = CENTRE): Promise<{ id: string; role: Role }> {
  const [row] = await db.insert(users).values({ role, name: `test ${role}`, lat: at.lat, lng: at.lng }).returning();
  return { id: row!.id, role };
}

export async function seedRider(capacity = 2): Promise<{ id: string; role: 'rider' }> {
  const user = await seedUser('rider');
  await db.insert(riders).values({ id: user.id, capacity });
  return { id: user.id, role: 'rider' };
}

/**
 * Inserts an order in any status with matching payment, timestamps and rider load.
 * PICKED_UP and DELIVERED need a riderId.
 */
export async function seedOrder(input: {
  status?: OrderStatus;
  customerId?: string;
  restaurantId?: string;
  riderId?: string;
  pickup?: Point;
  drop?: Point;
  total?: number;
  overrides?: Partial<typeof orders.$inferInsert>;
} = {}): Promise<OrderRow> {
  const status = input.status ?? 'PLACED';
  const pickup = input.pickup ?? CENTRE;
  const drop = input.drop ?? offsetPoint(pickup, 2, 45);
  const reached = (s: OrderStatus) =>
    ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'].indexOf(status) >=
    ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'].indexOf(s);
  const now = new Date();
  const [row] = await db
    .insert(orders)
    .values({
      customerId: input.customerId ?? (await seedUser('customer', drop)).id,
      restaurantId: input.restaurantId ?? (await seedUser('restaurant', pickup)).id,
      riderId: input.riderId ?? null,
      status,
      paymentStatus: reached('ACCEPTED') ? 'PAID' : 'PENDING',
      items: [{ name: 'Thali', quantity: 1, price: input.total ?? 250 }],
      total: input.total ?? 250,
      pickupLat: pickup.lat,
      pickupLng: pickup.lng,
      dropLat: drop.lat,
      dropLng: drop.lng,
      idempotencyKey: randomUUID(),
      requestHash: 'seed',
      promisedAt: new Date(now.getTime() + 40 * 60_000),
      acceptedAt: reached('ACCEPTED') ? now : null,
      readyAt: reached('READY') ? now : null,
      nextDispatchAt: status === 'READY' && !input.riderId ? now : null,
      assignedAt: input.riderId ? now : null,
      pickedUpAt: reached('PICKED_UP') ? now : null,
      deliveredAt: reached('DELIVERED') ? now : null,
      ...input.overrides,
    })
    .returning();
  if (input.riderId && (status === 'READY' || status === 'PICKED_UP')) {
    await db.update(riders).set({ activeOrders: sql`${riders.activeOrders} + 1` }).where(eq(riders.id, input.riderId));
  }
  return row!;
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** X-Signature header value for a raw webhook body. */
export function signWebhook(rawBody: string, secret = process.env.PAYMENT_WEBHOOK_SECRET!, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex')}`;
}

export async function waitFor<T>(probe: () => Promise<T | null | undefined | false>, timeoutMs = 10_000, everyMs = 50): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, everyMs));
  }
}
