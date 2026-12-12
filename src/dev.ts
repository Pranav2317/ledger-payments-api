/**
 * `npm run dev`: API + webhook dispatcher + a local signature-verifying
 * receiver, with the receiver registered as a webhook endpoint on first run.
 */
import { all } from './db/connection.js';
import { loadConfig } from './config.js';
import { closeOnSignal, startRuntime } from './runtime.js';
import { createEndpoint, type EndpointRow } from './webhooks/outbox.js';
import { WebhookReceiver } from './webhooks/receiver.js';

const config = loadConfig();
const receiver = new WebhookReceiver({ log: (l) => console.log(l) });
const receiverUrl = await receiver.listen(config.receiverPort);
const rt = await startRuntime(config);

let endpoints = all<EndpointRow>(rt.db, 'SELECT * FROM webhook_endpoints WHERE url = ?', receiverUrl);
if (endpoints.length === 0) {
  endpoints = [createEndpoint(rt.db, receiverUrl, config.defaultApiVersion, Date.now())];
}
receiver.setSecrets(endpoints.map((e) => e.secret));

console.log(`
  Ledger Payments API   ${rt.url}
  Webhook receiver      ${receiverUrl}  (endpoint ${endpoints[0]!.id})

  Try:
    curl -s -X POST ${rt.url}/v1/payment_intents -H "Idempotency-Key: k1" -H "Content-Type: application/json" -d '{"amount":2500,"currency":"usd"}'
`);

closeOnSignal(async () => {
  await rt.close();
  await receiver.close();
});
