import type { FastifyInstance } from 'fastify';
import { buildApp, type AppContext } from './app.js';
import type { Config } from './config.js';
import { openDatabase, type Db } from './db/connection.js';
import { migrate } from './db/migrate.js';
import { WebhookDispatcher } from './webhooks/dispatcher.js';

export interface Runtime {
  app: FastifyInstance;
  ctx: AppContext;
  db: Db;
  dispatcher: WebhookDispatcher;
  url: string;
  close(): Promise<void>;
}

/** Open DB, apply migrations, start HTTP + webhook dispatcher. */
export async function startRuntime(config: Config, host = '127.0.0.1'): Promise<Runtime> {
  const db = openDatabase(config.databasePath);
  const applied = migrate(db);
  const { app, ctx } = buildApp({
    db,
    defaultApiVersion: config.defaultApiVersion,
    feeBps: config.feeBps,
    logLevel: config.logLevel,
  });
  if (applied.length) app.log.info({ applied }, 'migrations applied');
  const dispatcher = new WebhookDispatcher(db, {
    policy: config.webhookPolicy,
    log: (msg, fields) => app.log.info(fields, msg),
  });
  const url = await app.listen({ port: config.port, host });
  dispatcher.start(config.webhookPollIntervalMs);
  return {
    app, ctx, db, dispatcher, url,
    async close() {
      await dispatcher.stop();
      await app.close();
      db.close();
    },
  };
}

export function closeOnSignal(close: () => Promise<void>): void {
  let closing = false;
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      if (closing) return;
      closing = true;
      close().then(() => process.exit(0), (err) => {
        console.error(err);
        process.exit(1);
      });
    });
  }
}
