import type { FastifyInstance } from 'fastify';
import { balances } from '../ledger/ledger.js';
import { checkInvariants } from '../ledger/invariants.js';
import type { AppContext } from '../app.js';

export function ledgerRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/v1/ledger/balances', async () => ({ object: 'ledger_balances', data: balances(ctx.db) }));

  // 200 when every invariant holds, 500 otherwise, so it can back an alert or a deploy gate.
  app.get('/v1/ledger/invariants', async (_req, reply) => {
    const report = checkInvariants(ctx.db);
    reply.code(report.ok ? 200 : 500);
    return { object: 'invariant_report', ...report };
  });
}
