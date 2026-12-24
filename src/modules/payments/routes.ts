import { and, eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { cleanText } from '../../lib/text.ts';
import { config } from '../../config.ts';
import { db } from '../../db/client.ts';
import { ORDER_STATUSES, orders, paymentEvents, type OrderRow } from '../../db/schema.ts';
import { AppError, badRequest, errorResponses, notFound } from '../../lib/errors.ts';
import { publishOrderChanged } from '../../lib/events.ts';
import { applyPayment } from '../orders/service.ts';
import { verifySignature } from './signature.ts';

const Amount = z.number().min(0).max(1_000_000_000);
const EventId = cleanText(200);

const SucceededEvent = z.object({
  id: EventId,
  type: z.literal('payment.succeeded'),
  data: z.object({ order_id: z.uuid(), amount: Amount }),
});
const FailedEvent = z.object({
  id: EventId,
  type: z.literal('payment.failed'),
  data: z.object({ order_id: z.uuid(), amount: Amount.optional() }),
});
const AnyEvent = z.object({ id: EventId, type: z.string().min(1).max(100), data: z.unknown().optional() });

const WebhookResponse = z.object({
  received: z.boolean(),
  duplicate: z.boolean(),
  order_id: z.string().optional(),
  order_status: z.enum(ORDER_STATUSES).optional(),
});

function check<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw badRequest(
    'VALIDATION_ERROR',
    'Request is not valid',
    parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
  );
}

function parseEvent(raw: Buffer) {
  let json: unknown;
  try {
    json = JSON.parse(raw.toString('utf8'));
  } catch {
    throw badRequest('INVALID_JSON', 'Body is not valid JSON');
  }
  const event = check(AnyEvent, json);
  if (event.type === 'payment.succeeded') return { kind: 'succeeded' as const, ...check(SucceededEvent, json) };
  if (event.type === 'payment.failed') return { kind: 'failed' as const, ...check(FailedEvent, json) };
  return { kind: 'other' as const, id: event.id, type: event.type };
}

type Outcome = { duplicate: boolean; order?: OrderRow; changed: boolean };

async function processEvent(event: ReturnType<typeof parseEvent>): Promise<Outcome> {
  // Not recorded: an event we ignore must not use up the id of a real payment.
  if (event.kind === 'other') return { duplicate: false, changed: false };
  return db.transaction(async (tx) => {
    // A concurrent delivery of the same id blocks here until we commit or roll back.
    // order_id is filled in afterwards: an unknown order must be a 404, not a foreign key error.
    const inserted = await tx
      .insert(paymentEvents)
      .values({ id: event.id, type: event.type, amount: event.data.amount ?? null })
      .onConflictDoNothing()
      .returning({ id: paymentEvents.id });
    if (inserted.length === 0) return { duplicate: true, changed: false };

    const orderId = event.data.order_id;
    let order: OrderRow;
    let changed: boolean;
    if (event.kind === 'succeeded') {
      ({ order, changed } = await applyPayment(tx, { orderId, amount: event.data.amount, eventId: event.id }));
    } else {
      const [updated] = await tx
        .update(orders)
        .set({ paymentStatus: 'FAILED', updatedAt: new Date() })
        .where(and(eq(orders.id, orderId), eq(orders.paymentStatus, 'PENDING')))
        .returning();
      const current = updated ?? (await tx.select().from(orders).where(eq(orders.id, orderId)))[0];
      if (!current) throw notFound('Order');
      order = current;
      changed = updated !== undefined;
    }
    await tx.update(paymentEvents).set({ orderId: order.id }).where(eq(paymentEvents.id, event.id));
    return { duplicate: false, order, changed };
  });
}

export const paymentRoutes: FastifyPluginAsyncZod = async (app) => {
  // The HMAC covers the exact bytes sent. Both calls only affect this encapsulated plugin.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.post(
    '/payments/webhook',
    {
      config: { rateLimit: false },
      // The schema below only documents the request. The body is still raw bytes at
      // validation time, and it is checked in the handler after the signature.
      validatorCompiler: () => (data) => ({ value: data }),
      schema: {
        tags: ['payments'],
        summary: 'Signed webhook from the payment provider',
        description:
          'X-Signature is `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. ' +
          'Events are processed once per id. Types other than payment.succeeded and payment.failed are stored and ignored.',
        security: [],
        headers: z.object({ 'x-signature': z.string().describe('t=<unix seconds>,v1=<hex HMAC-SHA256>') }),
        body: z.object({
          id: z.string(),
          type: z.string().describe('payment.succeeded or payment.failed'),
          data: z.object({ order_id: z.uuid(), amount: z.number() }),
        }),
        response: { 200: WebhookResponse, ...errorResponses(400, 401, 404, 422) },
      },
    },
    async (req) => {
      const body: unknown = req.body;
      const rawBody = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
      const header: unknown = req.headers['x-signature'];
      const result = verifySignature({
        header: typeof header === 'string' ? header : undefined,
        rawBody,
        secret: config.PAYMENT_WEBHOOK_SECRET,
        toleranceSeconds: config.WEBHOOK_TOLERANCE_SECONDS,
      });
      if (result === 'invalid') throw new AppError(401, 'INVALID_SIGNATURE', 'Missing or wrong webhook signature');
      if (result === 'stale') throw new AppError(401, 'STALE_SIGNATURE', 'Webhook timestamp is outside the tolerance');

      const { duplicate, order, changed } = await processEvent(parseEvent(rawBody));
      if (order && changed) await publishOrderChanged(order);
      return { received: true, duplicate, ...(order ? { order_id: order.id, order_status: order.status } : {}) };
    },
  );
};
