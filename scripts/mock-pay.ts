// The mock payment provider: signs a payment.succeeded event and sends it.
//   node --env-file-if-exists=.env scripts/mock-pay.ts <orderId> [baseUrl] [amount]
// Without an amount, the order total is read with the ADMIN_EMAIL / ADMIN_PASSWORD account.
import { randomUUID } from 'node:crypto';
import { signPayload } from '../src/modules/payments/signature.ts';

const [orderId, baseArg, amountArg] = process.argv.slice(2);
const base = (baseArg ?? `http://localhost:${process.env.PORT ?? 3000}`).replace(/\/+$/, '');
const secret = process.env.PAYMENT_WEBHOOK_SECRET;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

async function call(path: string, init?: RequestInit): Promise<any> {
  const res = await fetch(`${base}${path}`, init);
  const text = await res.text();
  if (!res.ok) fail(`${path} answered ${res.status}: ${text}`);
  return JSON.parse(text);
}

async function orderTotal(id: string): Promise<number> {
  const { ADMIN_EMAIL: email, ADMIN_PASSWORD: password } = process.env;
  if (!email || !password) fail('Pass the amount, or set ADMIN_EMAIL and ADMIN_PASSWORD so the total can be read');
  const { token } = await call('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const order = await call(`/api/orders/${id}`, { headers: { authorization: `Bearer ${token}` } });
  return order.total;
}

if (!orderId) fail('Usage: mock-pay.ts <orderId> [baseUrl] [amount]');
if (!secret) fail('PAYMENT_WEBHOOK_SECRET is not set');

const amount = amountArg === undefined ? await orderTotal(orderId) : Number(amountArg);
if (!Number.isFinite(amount)) fail(`Not an amount: ${amountArg}`);

const body = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount } });
const answer = await call('/api/payments/webhook', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-signature': signPayload(body, secret) },
  body,
});
console.log(JSON.stringify(answer));
