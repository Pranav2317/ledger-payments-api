import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SignatureVerificationError, verifySignature } from './signing.js';

export interface ReceivedEvent {
  id: string;
  type: string;
  deliveryId: string | undefined;
  body: Record<string, unknown>;
}

export interface ReceiverOptions {
  secrets?: string[];
  toleranceSeconds?: number;
  log?: (line: string) => void;
}

/**
 * Minimal example of a correct webhook consumer:
 *  1. read the RAW body (re-serialising JSON would change the bytes and break the MAC)
 *  2. verify signature + timestamp window before trusting anything
 *  3. dedupe on event id, because delivery is at-least-once
 *  4. return 2xx quickly
 */
export class WebhookReceiver {
  readonly received: ReceivedEvent[] = [];
  readonly rejected: { reason: string }[] = [];
  duplicates = 0;
  private readonly seen = new Set<string>();
  private failuresToSimulate = 0;
  private secrets: string[];
  private server: Server | undefined;

  constructor(private readonly opts: ReceiverOptions = {}) {
    this.secrets = opts.secrets ?? [];
  }

  setSecrets(secrets: string[]): void {
    this.secrets = secrets;
  }

  /** Respond 503 to the next `n` valid deliveries (to demo retries). */
  simulateOutage(n: number): void {
    this.failuresToSimulate = n;
  }

  async listen(port = 0): Promise<string> {
    const log = this.opts.log ?? (() => {});
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const header = req.headers['ledger-signature'];
        try {
          verifySignature(raw, Array.isArray(header) ? header[0] : header, this.secrets, {
            toleranceSeconds: this.opts.toleranceSeconds,
          });
        } catch (err) {
          const reason = err instanceof SignatureVerificationError ? err.reason : 'error';
          this.rejected.push({ reason });
          log(`[receiver] rejected delivery: ${reason}`);
          res.writeHead(400).end();
          return;
        }
        if (this.failuresToSimulate > 0) {
          this.failuresToSimulate--;
          log('[receiver] verified, but simulating an outage -> 503');
          res.writeHead(503).end();
          return;
        }
        const body = JSON.parse(raw) as { id: string; type: string };
        if (this.seen.has(body.id)) {
          this.duplicates++;
          log(`[receiver] duplicate ${body.id} ignored`);
        } else {
          this.seen.add(body.id);
          const deliveryHeader = req.headers['ledger-delivery-id'];
          this.received.push({ id: body.id, type: body.type, deliveryId: Array.isArray(deliveryHeader) ? deliveryHeader[0] : deliveryHeader, body });
          log(`[receiver] verified ${body.type} (${body.id})`);
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"received":true}');
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(port, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/webhooks`;
  }

  async close(): Promise<void> {
    if (this.server) await new Promise<void>((r) => this.server!.close(() => r()));
  }
}
