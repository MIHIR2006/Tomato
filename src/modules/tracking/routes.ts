import type { OutgoingHttpHeaders } from 'node:http';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { config } from '../../config.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { actorOf, requireRole } from '../../plugins/auth.ts';
import { getOrderFor } from '../orders/service.ts';
import { isFinal, streamOrder, TrackMessage } from './stream.ts';

const FINAL_EVENT_ID = /-(DELIVERED|CANCELLED)$/;

/** Streams open in this process, per user. */
const openStreams = new Map<string, number>();

export const trackingRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/orders/:id/track',
    {
      exposeHeadRoute: false,
      config: { allowQueryToken: true },
      schema: {
        tags: ['tracking'],
        summary: 'Live order tracking (Server-Sent Events)',
        description: [
          'Streams `text/event-stream`. Each event is unnamed (`onmessage` in EventSource) and its `data:` line is the JSON below, always with the full state:',
          '',
          '- `snapshot`: sent once, right after connecting',
          '- `status`: the order changed status or got a rider',
          '- `location`: the rider moved',
          '- `eta`: every 10 seconds, even when the rider is silent',
          '',
          'A comment line (`: keep-alive`) is sent every 15 seconds. The stream ends after DELIVERED or CANCELLED.',
          'For the parties to the order and admins. EventSource cannot send headers, so the token may be passed as `?token=`.',
        ].join('\n'),
        params: z.object({ id: z.uuid() }),
        querystring: z.object({ token: z.string().optional().describe('JWT, instead of the Authorization header') }),
        response: {
          200: { description: 'Event stream', content: { 'text/event-stream': { schema: TrackMessage } } },
          204: z.null().describe('Reconnect after the final event: tells EventSource to stop'),
          ...errorResponses(400, 401, 403, 404, 429),
        },
      },
      preValidation: requireRole(),
    },
    async (req, reply) => {
      const order = await getOrderFor(req.params.id, actorOf(req));

      // EventSource reconnects whenever a stream ends. 204 stops it once it has seen the end.
      const lastEventId = req.headers['last-event-id'];
      if (isFinal(order.status) && typeof lastEventId === 'string' && FINAL_EVENT_ID.test(lastEventId)) {
        return reply.status(204).send(null);
      }

      const viewer = actorOf(req).id;
      const open = openStreams.get(viewer) ?? 0;
      if (open >= config.TRACK_STREAMS_MAX) {
        throw new AppError(429, 'TOO_MANY_STREAMS', `At most ${config.TRACK_STREAMS_MAX} open streams per user`);
      }
      openStreams.set(viewer, open + 1);
      reply.raw.once('close', () => {
        const left = (openStreams.get(viewer) ?? 1) - 1;
        if (left > 0) openStreams.set(viewer, left);
        else openStreams.delete(viewer);
      });

      const headers = reply.getHeaders() as OutgoingHttpHeaders; // CORS and rate limit headers set by the hooks
      reply.hijack();
      reply.raw.writeHead(200, {
        ...headers,
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
        connection: 'keep-alive',
      });
      reply.raw.flushHeaders();
      streamOrder(reply.raw, order, req.log);
      return reply;
    },
  );
};
