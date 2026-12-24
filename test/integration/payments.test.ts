import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.ts';
import { db } from '../../src/db/client.ts';
import { orderEvents, orders, paymentEvents } from '../../src/db/schema.ts';
import { paymentRoutes } from '../../src/modules/payments/routes.ts';
import { seedOrder, signWebhook } from '../helpers.ts';

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
});

const nowSeconds = () => Math.floor(Date.now() / 1000);

const succeeded = (orderId: string, amount = 250, id = `evt_${randomUUID()}`) =>
  JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });

const send = (body: string, signature: string | null = signWebhook(body)) =>
  app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    headers: { 'content-type': 'application/json', ...(signature === null ? {} : { 'x-signature': signature }) },
    payload: body,
  });

const orderRow = async (id: string) => (await db.select().from(orders).where(eq(orders.id, id)))[0]!;
const paymentRows = (orderId: string) => db.select().from(paymentEvents).where(eq(paymentEvents.orderId, orderId));
const successEffects = (orderId: string) =>
  db.select().from(orderEvents).where(and(eq(orderEvents.orderId, orderId), eq(orderEvents.type, 'PAYMENT_SUCCEEDED')));

describe('POST /api/payments/webhook', () => {
  it('accepts the order on a valid event', async () => {
    const order = await seedOrder();
    const res = await send(succeeded(order.id));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true, duplicate: false, order_id: order.id, order_status: 'ACCEPTED' });
    expect(await orderRow(order.id)).toMatchObject({ status: 'ACCEPTED', paymentStatus: 'PAID' });
    expect(await paymentRows(order.id)).toHaveLength(1);
  });

  it('verifies the exact bytes, not re-serialised JSON', async () => {
    const order = await seedOrder();
    const body = `{ "id": "evt_${randomUUID()}",\n  "type": "payment.succeeded",\n  "data": { "order_id": "${order.id}", "amount": 250.00 } }`;
    expect((await send(body)).statusCode).toBe(200);
  });

  const forged: [string, (body: string) => [string, string | null], string][] = [
    ['wrong secret', (b) => [b, signWebhook(b, 'whsec_wrong')], 'INVALID_SIGNATURE'],
    ['tampered body', (b) => [b.replace('250', '1'), signWebhook(b)], 'INVALID_SIGNATURE'],
    ['missing header', (b) => [b, null], 'INVALID_SIGNATURE'],
    ['malformed header', (b) => [b, 't=now,v1=nothex'], 'INVALID_SIGNATURE'],
    ['old timestamp', (b) => [b, signWebhook(b, undefined, nowSeconds() - 3600)], 'STALE_SIGNATURE'],
    ['far-future timestamp', (b) => [b, signWebhook(b, undefined, nowSeconds() + 3600)], 'STALE_SIGNATURE'],
  ];

  it.each(forged)('rejects a %s with 401', async (_name, forge, code) => {
    const order = await seedOrder();
    const res = await send(...forge(succeeded(order.id)));
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe(code);
    expect(await orderRow(order.id)).toMatchObject({ status: 'PLACED', paymentStatus: 'PENDING' });
    expect(await paymentRows(order.id)).toHaveLength(0);
  });

  it('has no second effect when an event is replayed', async () => {
    const order = await seedOrder();
    const body = succeeded(order.id);
    expect((await send(body)).statusCode).toBe(200);
    const again = await send(body);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ received: true, duplicate: true });
    expect(await paymentRows(order.id)).toHaveLength(1);
    expect(await successEffects(order.id)).toHaveLength(1);
  });

  it('has one effect for 20 parallel deliveries', async () => {
    const order = await seedOrder();
    const body = succeeded(order.id);
    const results = await Promise.all(Array.from({ length: 20 }, () => send(body)));
    expect(results.map((r) => r.statusCode)).toEqual(Array(20).fill(200));
    expect(results.filter((r) => r.json().duplicate === false)).toHaveLength(1);
    expect(await paymentRows(order.id)).toHaveLength(1);
    expect(await successEffects(order.id)).toHaveLength(1);
  });

  it('rolls back on an amount mismatch so the corrected event works', async () => {
    const order = await seedOrder();
    const id = `evt_${randomUUID()}`;
    const wrong = await send(succeeded(order.id, 249.99, id));
    expect(wrong.statusCode).toBe(422);
    expect(wrong.json().error.code).toBe('AMOUNT_MISMATCH');
    expect(await orderRow(order.id)).toMatchObject({ status: 'PLACED', paymentStatus: 'PENDING' });
    const right = await send(succeeded(order.id, 250, id));
    expect(right.json()).toMatchObject({ duplicate: false, order_status: 'ACCEPTED' });
  });

  it('answers 404 for an unknown order', async () => {
    const res = await send(succeeded(randomUUID()));
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });

  it('marks a pending payment as failed, but never a paid one', async () => {
    const pending = await seedOrder();
    const paid = await seedOrder({ status: 'ACCEPTED' });
    for (const order of [pending, paid]) {
      const body = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.failed', data: { order_id: order.id } });
      expect((await send(body)).statusCode).toBe(200);
    }
    expect((await orderRow(pending.id)).paymentStatus).toBe('FAILED');
    expect((await orderRow(paid.id)).paymentStatus).toBe('PAID');
  });

  it('ignores an unknown type without using up its event id', async () => {
    const order = await seedOrder();
    const id = `evt_${randomUUID()}`;
    const noise = JSON.stringify({ id, type: 'payment.refunded', data: { anything: true } });
    expect((await send(noise)).json()).toEqual({ received: true, duplicate: false });
    expect((await send(succeeded(order.id, 250, id))).json()).toMatchObject({ duplicate: false, order_status: 'ACCEPTED' });
  });

  it('answers 400, not 500, for an event id Postgres cannot store', async () => {
    expect((await send(JSON.stringify({ id: 'a\0b', type: 'payment.refunded', data: {} }))).statusCode).toBe(400);
  });

  it('answers 400 for a signed body that is not valid', async () => {
    const notJson = await send('{not json');
    expect(notJson.statusCode).toBe(400);
    expect(notJson.json().error.code).toBe('INVALID_JSON');
    const badShape = await send(JSON.stringify({ id: 'evt_shape', type: 'payment.succeeded', data: {} }));
    expect(badShape.statusCode).toBe(400);
    expect(badShape.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('keeps the raw body parser inside the payments plugin', async () => {
    const probe = Fastify();
    probe.setValidatorCompiler(validatorCompiler);
    probe.setSerializerCompiler(serializerCompiler);
    await probe.register(paymentRoutes);
    probe.post('/probe', async (req) => ({ raw: Buffer.isBuffer(req.body), body: req.body }));
    const res = await probe.inject({ method: 'POST', url: '/probe', payload: { a: 1 } });
    expect(res.json()).toEqual({ raw: false, body: { a: 1 } });
    await probe.close();
  });
});
