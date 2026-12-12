import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { PAYMENT_STATUSES } from '../domain/state-machine.js';
import { listQuery, parse } from '../http/validation.js';
import { paymentIntentResource } from '../payments/resources.js';
import type { AppContext } from '../app.js';

const createBody = z.strictObject({
  amount: z.number().int(),
  currency: z.string().min(3).max(3),
  description: z.string().max(500).optional(),
});
const confirmBody = z.strictObject({ payment_method: z.string().min(1) });
const listQ = listQuery.extend({ status: z.enum(PAYMENT_STATUSES).optional() });
const idParams = z.object({ id: z.string() });

export function paymentIntentRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.post('/v1/payment_intents', async (req, reply) => {
    const body = parse(createBody, req.body);
    reply.code(201);
    return paymentIntentResource(ctx.payments.createPaymentIntent(body));
  });

  app.get('/v1/payment_intents', async (req) => {
    const q = parse(listQ, req.query);
    return ctx.payments.listPaymentIntents({ limit: q.limit, startingAfter: q.starting_after, status: q.status });
  });

  app.get('/v1/payment_intents/:id', async (req) => {
    const { id } = parse(idParams, req.params);
    return paymentIntentResource(ctx.payments.getPaymentIntent(id));
  });

  app.post('/v1/payment_intents/:id/confirm', async (req) => {
    const { id } = parse(idParams, req.params);
    const body = parse(confirmBody, req.body);
    return paymentIntentResource(await ctx.payments.confirmPaymentIntent(id, body.payment_method));
  });

  app.post('/v1/payment_intents/:id/cancel', async (req) => {
    const { id } = parse(idParams, req.params);
    parse(z.strictObject({}), req.body);
    return paymentIntentResource(ctx.payments.cancelPaymentIntent(id));
  });

  // Simulates the processor's asynchronous callback for payments left in `processing`.
  app.post('/v1/test_helpers/payment_intents/:id/settle', async (req) => {
    const { id } = parse(idParams, req.params);
    const body = parse(
      z.strictObject({ outcome: z.enum(['succeeded', 'failed']), failure_code: z.string().optional() }),
      req.body,
    );
    const result = body.outcome === 'succeeded'
      ? { outcome: 'succeeded' as const }
      : { outcome: 'failed' as const, code: body.failure_code ?? 'card_declined', message: 'The processor declined the payment.' };
    return paymentIntentResource(ctx.payments.settle(id, result));
  });
}
