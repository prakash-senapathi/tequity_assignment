// Web role: the HTTPS webhook endpoint (plain HTTP in the demo).
import http from 'node:http';
import { Store } from './store';
import { applyWebhook, verifySignature } from './inbound';

export function startWebhookServer(store: Store, port: number, secret: string) {
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/webhooks/salesforce') return res.writeHead(404).end();
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const reply = (status: number, body: unknown) =>
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      if (!verifySignature(secret, raw, req.headers['x-signature'] as string)) return reply(401, { error: 'bad signature' });
      let w;
      try {
        w = JSON.parse(raw);
      } catch {
        return reply(400, { error: 'bad json' });
      }
      try {
        const r = applyWebhook(store, w);
        reply(r.status, r);
      } catch (e) {
        reply(503, { error: (e as Error).message }); // DB trouble: let Salesforce retry
      }
    });
  });
  return new Promise<http.Server>((r) => server.listen(port, () => r(server)));
}
