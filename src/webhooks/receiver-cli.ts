// Standalone receiver: WEBHOOK_SECRET=whsec_... npm run receiver
import { WebhookReceiver } from './receiver.js';

const secrets = (process.env.WEBHOOK_SECRET ?? '').split(',').filter(Boolean);
if (secrets.length === 0) {
  console.error('Set WEBHOOK_SECRET (comma-separated to accept several during rotation).');
  process.exit(1);
}
const receiver = new WebhookReceiver({ secrets, log: console.log });
const url = await receiver.listen(Number(process.env.RECEIVER_PORT ?? 4100));
console.log(`webhook receiver listening on ${url}`);
