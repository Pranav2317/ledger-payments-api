import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { listQuery, parse } from '../http/validation.js';
import { refundResource } from '../payments/resources.js';
import type { AppContext } from '../app.js';

const createBody = z.strictObject({
  payment_intent: z.string().min(1),
  amount: z.number().int().optional(),
  reason: z.enum(['duplicate', 'fraudulent', 'requested_by_customer']).optional(),
});

export function refundRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.post('/v1/refunds', async (req, reply) => {
    const body = parse(createBody, req.body);
    reply.code(201);
    return refundResource(ctx.payments.createRefund(body));
  });

  app.get('/v1/refunds', async (req) => {
    const q = parse(listQuery.extend({ payment_intent: z.string().optional() }), req.query);
    return ctx.payments.listRefunds({ limit: q.limit, startingAfter: q.starting_after, paymentIntent: q.payment_intent });
  });

  app.get('/v1/refunds/:id', async (req) => {
    const { id } = parse(z.object({ id: z.string() }), req.params);
    return refundResource(ctx.payments.getRefund(id));
  });
}
