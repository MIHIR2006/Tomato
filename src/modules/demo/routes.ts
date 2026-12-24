import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { OutgoingHttpHeaders } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { clientIp } from '../../lib/client-ip.ts';
import { conflict, errorResponses } from '../../lib/errors.ts';
import { startCity, type City, type CityOptions } from './city.ts';
import { createFeed } from './feed.ts';

const RunJson = z.object({
  id: z.string(),
  state: z.enum(['running', 'stopping', 'finished', 'stopped', 'timed_out', 'failed']),
  riders: z.number(),
  orders: z.number(),
  seconds: z.number(),
  started_at: z.string(),
  ended_at: z.string().nullable(),
  error: z.string().nullable(),
});

const RunInput = z.object({
  riders: z.number().int().min(1).max(60).default(40),
  orders: z.number().int().min(1).max(150).default(80),
  seconds: z.number().int().min(20).max(120).default(60).describe('New orders arrive during the first half; the last deliveries can take a little longer than this'),
});

/** Registered under /api, only when EVAL_HOOKS_ENABLED. */
export const demoRoutes: FastifyPluginAsyncZod = async (app) => {
  const feed = createFeed(app.log);
  let active: { city: City; ended: Promise<void> } | null = null;

  function start(options: CityOptions): void {
    feed.open({ ...options, id: randomUUID(), state: 'running', started_at: new Date().toISOString(), ended_at: null, error: null });
    const following = new AbortController();
    const city = startCity((request) => app.inject(request), app.signToken({ id: randomUUID(), role: 'admin' }), options, feed.observer);
    const followed = feed.follow(city, following.signal);
    const stopFollowing = async () => {
      following.abort();
      await followed;
    };
    const ended = city.done
      .then(
        async (outcome) => {
          await stopFollowing();
          await feed.close(outcome); // no longer watching the riders
          await city.sendRidersHome();
        },
        async (err: Error) => {
          app.log.error({ err }, 'demo run failed');
          await stopFollowing();
          await feed.close('failed', err.message);
        },
      )
      .finally(() => {
        active = null;
      });
    active = { city, ended };
  }

  // Redis and Postgres are closed after the app, so the last reads still work here.
  app.addHook('onClose', async () => {
    active?.city.stop(false);
    await active?.ended;
    feed.disconnect();
  });

  app.post(
    '/demo/run',
    {
      schema: {
        tags: ['demo'],
        summary: 'Start the demo city shown at /demo',
        description:
          'Riders, restaurants and customers in Jaipur that use this same HTTP API like outside clients. One run at a time. ' +
          'Ends when every order is delivered, 90 seconds after `seconds` at the latest.',
        security: [],
        body: z.preprocess((v) => v ?? {}, RunInput),
        response: { 202: z.object({ run_id: z.string(), run: RunJson }), ...errorResponses(400, 409, 429) },
      },
    },
    async (req, reply) => {
      if (active) throw conflict('DEMO_RUNNING', 'A demo run is already going', { run_id: feed.run()!.id });
      start(req.body);
      const run = feed.run()!;
      return reply.status(202).send({ run_id: run.id, run });
    },
  );

  app.post(
    '/demo/stop',
    {
      schema: {
        tags: ['demo'],
        summary: 'Stop the demo run and cancel its waiting orders',
        security: [],
        response: { 202: z.object({ run_id: z.string().nullable(), stopping: z.boolean() }), ...errorResponses(429) },
      },
    },
    async (_req, reply) => {
      const stopping = active !== null;
      if (active && feed.run()!.state === 'running') {
        feed.setState('stopping');
        active.city.stop(true);
      }
      return reply.status(202).send({ run_id: feed.run()?.id ?? null, stopping });
    },
  );

  app.get(
    '/demo/stream',
    {
      exposeHeadRoute: false,
      schema: {
        tags: ['demo'],
        summary: 'Live demo run (Server-Sent Events)',
        description: [
          'Only the current demo run, never other users. Each `data:` line is JSON with a `type`:',
          '',
          '- `snapshot`: everything so far, sent on connect and when a run starts',
          '- `riders`: riders that moved, about twice a second',
          '- `events`: orders placed, offered, accepted, expired and so on, with the new state of those orders',
          '- `stats`: counters, latency and both guarantees, computed by Postgres every second',
          '- `run`: the run changed state',
        ].join('\n'),
        security: [],
        response: {
          200: { description: 'Event stream', content: { 'text/event-stream': { schema: z.looseObject({ type: z.string() }) } } },
          ...errorResponses(429, 503),
        },
      },
    },
    async (req, reply) => {
      const address = clientIp(req);
      feed.assertRoomFor(address);
      const headers = reply.getHeaders() as OutgoingHttpHeaders;
      reply.hijack();
      reply.raw.writeHead(200, {
        ...headers,
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
        connection: 'keep-alive',
      });
      feed.addClient(reply.raw, address);
      return reply;
    },
  );
};

const HTML = 'text/html; charset=utf-8';
/** Fixed list: nothing from the request is ever used to open a file. */
const ASSETS = [
  { url: '/demo', file: 'demo.html', type: HTML },
  { url: '/demo/walkthrough', file: 'walkthrough.html', type: HTML },
  { url: '/demo/demo.css', file: 'demo.css', type: 'text/css; charset=utf-8' },
  { url: '/demo/demo.js', file: 'demo.js', type: 'text/javascript; charset=utf-8' },
  { url: '/demo/map.js', file: 'map.js', type: 'text/javascript; charset=utf-8' },
  { url: '/demo/mark.svg', file: 'mark.svg', type: 'image/svg+xml' },
  { url: '/demo/glyphs.js', file: 'glyphs.js', type: 'text/javascript; charset=utf-8' },
] as const;

const CSP = [
  "default-src 'none'",
  "script-src 'self' https://cdnjs.cloudflare.com",
  "style-src 'self' https://cdnjs.cloudflare.com https://fonts.googleapis.com",
  'font-src https://fonts.gstatic.com',
  "img-src 'self' data: https://cdnjs.cloudflare.com https://tile.openstreetmap.org",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

/** Registered at the root: GET /demo and its assets. */
export const demoPage: FastifyPluginAsyncZod = async (app) => {
  for (const { url, file, type } of ASSETS) {
    const path = fileURLToPath(new URL(`../../../public/${file}`, import.meta.url));
    app.get(url, { schema: { hide: true } }, async (_req, reply) =>
      reply
        .headers({ 'content-type': type, 'cache-control': 'no-cache', 'content-security-policy': CSP, 'x-content-type-options': 'nosniff' })
        .send(await readFile(path)),
    );
  }
};
