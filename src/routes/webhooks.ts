import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { all, type Param } from '../db/connection.js';
import { decodeCursor, toPage } from '../http/pagination.js';
import { listQuery, parse } from '../http/validation.js';
import { createEndpoint, deliveryResource, endpointResource, redriveDelivery, type DeliveryRow } from '../webhooks/outbox.js';
import type { AppContext } from '../app.js';

export function webhookRoutes(app: FastifyInstance, ctx: AppContext): void {
  // The endpoint is pinned to the API version of the request that created it.
  app.post('/v1/webhook_endpoints', async (req, reply) => {
    const body = parse(z.strictObject({ url: z.string().min(1) }), req.body);
    reply.code(201);
    return endpointResource(createEndpoint(ctx.db, body.url, req.apiVersion, ctx.clock()), true);
  });

  app.get('/v1/webhook_deliveries', async (req) => {
    const q = parse(listQuery.extend({ status: z.enum(['pending', 'in_flight', 'delivered', 'dead']).optional() }), req.query);
    const where: string[] = [];
    const params: Param[] = [];
    if (q.starting_after) {
      where.push('seq < ?');
      params.push(decodeCursor(q.starting_after));
    }
    if (q.status) {
      where.push('status = ?');
      params.push(q.status);
    }
    const rows = all<DeliveryRow>(ctx.db,
      `SELECT * FROM webhook_deliveries ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY seq DESC LIMIT ?`,
      ...params, q.limit + 1);
    return toPage(rows, q.limit, deliveryResource);
  });

  app.post('/v1/webhook_deliveries/:id/retry', async (req) => {
    const { id } = parse(z.object({ id: z.string() }), req.params);
    return deliveryResource(redriveDelivery(ctx.db, id, ctx.clock()));
  });
}
