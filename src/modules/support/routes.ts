import { and, desc, eq, notInArray } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { config } from '../../config.ts';
import { db } from '../../db/client.ts';
import { ORDER_STATUSES, orders } from '../../db/schema.ts';
import { errorResponses, notFound } from '../../lib/errors.ts';
import { actorOf, requireRole } from '../../plugins/auth.ts';
import { getOrderEvents, getOrderFor } from '../orders/service.ts';
import { askModel } from './agent.ts';
import { DELAY_REASONS } from './delay.ts';
import { templateAnswer } from './template.ts';
import { gatherFacts, TOOLS } from './tools.ts';

const AskBody = z.preprocess(
  (v) => {
    if (!v || typeof v !== 'object') return v;
    const o = v as Record<string, unknown>;
    return { question: o.question ?? o.message ?? o.query ?? o.text, order_id: o.order_id ?? o.orderId ?? undefined };
  },
  z.object({ question: z.string().trim().min(1).max(1000), order_id: z.uuid().optional() }),
);

const AskResponse = z.object({
  answer: z.string(),
  order_id: z.string(),
  status: z.enum(ORDER_STATUSES),
  eta_minutes: z.number().nullable(),
  delay: z.object({ is_late: z.boolean(), reason: z.enum(DELAY_REASONS), minutes_late: z.number(), explanation: z.string() }),
  tools_used: z.array(z.string()),
  source: z.enum(['llm', 'template']),
});

/** The caller's newest order still in progress, else their newest one. */
async function latestOrderId(customerId: string): Promise<string> {
  const newest = (active: boolean) =>
    db
      .select({ id: orders.id })
      .from(orders)
      .where(
        and(eq(orders.customerId, customerId), active ? notInArray(orders.status, ['DELIVERED', 'CANCELLED']) : undefined),
      )
      .orderBy(desc(orders.createdAt))
      .limit(1);
  const row = (await newest(true))[0] ?? (await newest(false))[0];
  if (!row) throw notFound('Order');
  return row.id;
}

export const supportRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/support/ask',
    {
      schema: {
        tags: ['support'],
        summary: 'Ask where an order is or why it is late',
        body: AskBody,
        response: { 200: AskResponse, ...errorResponses(400, 401, 403, 404, 429) },
      },
      preValidation: requireRole('customer', 'admin'),
      config: { rateLimit: { max: config.RATE_LIMIT_SUPPORT_MAX, timeWindow: '1 minute' } },
    },
    async (req) => {
      const actor = actorOf(req);
      const { question, order_id } = req.body;
      const order = await getOrderFor(order_id ?? (await latestOrderId(actor.id)), actor);
      const facts = await gatherFacts(order, await getOrderEvents(order.id));
      const model = await askModel(question, facts);
      return {
        answer: model?.answer ?? templateAnswer(question, facts),
        order_id: facts.order_id,
        status: facts.status,
        eta_minutes: facts.eta_minutes,
        delay: facts.delay,
        tools_used: model?.toolsUsed ?? TOOLS.map((t) => t.name),
        source: model ? ('llm' as const) : ('template' as const),
      };
    },
  );
};
