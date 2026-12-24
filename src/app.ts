import { readFile } from 'node:fs/promises';
import compress from '@fastify/compress';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify from 'fastify';
import { jsonSchemaTransform, serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { config } from './config.ts';
import { db } from './db/client.ts';
import { clientIp } from './lib/client-ip.ts';
import { AppError, registerErrorHandling } from './lib/errors.ts';
import { serveFonts } from './lib/public-files.ts';
import { authPlugin } from './plugins/auth.ts';
import { redis } from './redis.ts';
import { authRoutes } from './modules/auth/routes.ts';
import { evalRoutes } from './modules/eval/routes.ts';
import { orderRoutes } from './modules/orders/routes.ts';
import { riderRoutes } from './modules/riders/routes.ts';
import { trackingRoutes } from './modules/tracking/routes.ts';
import { offerRoutes } from './modules/dispatch/routes.ts';
import { paymentRoutes } from './modules/payments/routes.ts';
import { supportRoutes } from './modules/support/routes.ts';
import { opsRoutes } from './modules/ops/routes.ts';
import { demoPage, demoRoutes } from './modules/demo/routes.ts';
import { insightRoutes, metricsRoute } from './modules/insights/routes.ts';

/** Order and introduction of the sections in the API docs. */
const API_SECTIONS = [
  ['auth', 'Accounts and tokens'],
  ['orders', 'Place an order and move it from PLACED to DELIVERED'],
  ['payments', 'The signed webhook that accepts an order'],
  ['riders', 'Location pings'],
  ['dispatch', 'Offers to riders: 30 seconds to answer, then the next rider'],
  ['tracking', 'Live status, rider position and ETA'],
  ['support', 'Questions answered from order data'],
  ['ops', 'Delays, surge and proof of the guarantees'],
  ['eval', 'Test hooks'],
  ['demo', 'The live city at /demo'],
  ['system', 'Health'],
] as const;

export async function buildApp() {
  const app = Fastify({
    logger: {
      level: config.LOG_LEVEL,
      // SSE clients may pass their token in the query string; keep it out of the logs.
      serializers: { req: (req) => ({ method: req.method, url: req.url?.split('?')[0], id: req.id }) },
    },
    trustProxy: true,
    genReqId: () => randomUUID(),
    forceCloseConnections: true,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandling(app);

  // Many clients send Content-Type: application/json on a POST without a body, for
  // example on accept. Routes that need a body still refuse it through their schema.
  const parseJson = app.getDefaultJsonParser('error', 'error');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (body === '') done(null, undefined);
    else void parseJson(req, body as string, done);
  });

  await app.register(cors, { origin: true });
  await app.register(authPlugin);
  await app.register(rateLimit, {
    max: config.RATE_LIMIT_MAX,
    timeWindow: '1 minute',
    redis,
    nameSpace: 'rl:',
    skipOnError: true,
    keyGenerator: (req) => (req.actor ? `actor:${req.actor.id}` : `ip:${clientIp(req)}`),
    errorResponseBuilder: (_req, ctx) =>
      new AppError(429, 'RATE_LIMITED', `Too many requests, retry in ${ctx.after}`, { limit: ctx.max }),
  });
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live API',
        version: '1.0.0',
        description:
          'Order dispatch and live tracking for one city. Create test users with `POST /api/eval/actors`, press **Authorize** and paste a token to call the other routes.' +
          (config.EVAL_HOOKS_ENABLED ? '\n\n[Watch a live run](/demo)' : ''),
      },
      tags: API_SECTIONS.map(([name, description]) => ({ name, description })),
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      security: [{ bearer: [] }],
    },
    transform: jsonSchemaTransform,
  });
  const [docsCss, mark] = await Promise.all(['docs.css', 'mark.svg'].map((f) => readFile(new URL(`../public/${f}`, import.meta.url))));
  serveFonts(app);
  // Swagger UI is 2 MB of scripts. Compressed here only: the API answers are small and frequent.
  await app.register(async (docs) => {
    await docs.register(compress, { encodings: ['br', 'gzip'] });
    docs.addHook('onSend', async (req, reply, payload) => {
      if (/\/static\/swagger-ui[\w.-]*\.(js|css)$/.test(req.url)) reply.header('cache-control', 'public, max-age=86400');
      return payload;
    });
    await docs.register(swaggerUi, {
      routePrefix: '/docs',
      uiConfig: { docExpansion: 'list', defaultModelsExpandDepth: -1, persistAuthorization: true },
      logo: { type: 'image/svg+xml', content: mark! },
      theme: {
        title: 'Tomato Live API',
        css: [{ filename: 'tomato.css', content: docsCss!.toString('utf8') }],
        favicon: [{ filename: 'mark.svg', rel: 'icon', type: 'image/svg+xml', sizes: 'any', content: mark! }],
      },
    });
  });

  app.get('/', { schema: { hide: true } }, async (_req, reply) => reply.redirect(config.EVAL_HOOKS_ENABLED ? '/demo' : '/docs'));
  app.get('/health', { schema: { tags: ['system'], summary: 'Whether Postgres and Redis answer', security: [] }, config: { rateLimit: false } }, async (_req, reply) => {
    const [pg, rd] = await Promise.allSettled([db.execute(sql`select 1`), redis.ping()]);
    const ok = pg.status === 'fulfilled' && rd.status === 'fulfilled';
    return reply.status(ok ? 200 : 503).send({ ok, postgres: pg.status === 'fulfilled', redis: rd.status === 'fulfilled' });
  });

  await app.register(
    async (api) => {
      await api.register(authRoutes);
      if (config.EVAL_HOOKS_ENABLED) await api.register(evalRoutes);
      await api.register(orderRoutes);
      await api.register(riderRoutes);
      await api.register(trackingRoutes);
      await api.register(offerRoutes);
      await api.register(paymentRoutes);
      await api.register(supportRoutes);
      await api.register(opsRoutes);
      await api.register(insightRoutes);
      if (config.EVAL_HOOKS_ENABLED) await api.register(demoRoutes);
    },
    { prefix: '/api' },
  );
  await app.register(metricsRoute);
  if (config.EVAL_HOOKS_ENABLED) await app.register(demoPage);

  await app.ready();
  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;
