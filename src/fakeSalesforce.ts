// A fake Salesforce: record API (PATCH update, PATCH upsert by Portal_Id__c),
// switchable down / 429, request log for checking the cap, and webhooks
// sent to our endpoint after every write (including echoes of our own writes).
import http from 'node:http';
import { sign } from './inbound';
import { INTEGRATION_USER, ObjectType, Webhook } from './types';

export class FakeSalesforce {
  records = new Map<string, { type: string; fields: Record<string, string>; portalId?: string }>();
  requestTimes: number[] = [];
  mode: 'up' | 'down' = 'up';
  throttleNext = 0; // answer the next N calls with 429
  refused = 0; // calls that hit us while down
  private server?: http.Server;
  private seq = 1000;

  constructor(private port: number, private webhookUrl: string, private secret: string) {}

  start() {
    this.server = http.createServer((req, res) => this.handle(req, res));
    return new Promise<void>((r) => this.server!.listen(this.port, r));
  }
  stop() {
    this.server?.closeAllConnections();
    return new Promise<void>((r) => this.server!.close(() => r()));
  }

  /** Max calls seen in any sliding 1,000 ms window. */
  maxPerSecond() {
    let max = 0;
    for (let i = 0; i < this.requestTimes.length; i++) {
      let n = 0;
      for (let j = i; j < this.requestTimes.length && this.requestTimes[j] - this.requestTimes[i] < 1000; j++) n++;
      max = Math.max(max, n);
    }
    return max;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse) {
    if (this.mode === 'down') {
      this.refused++;
      return req.socket.destroy(); // looks like unreachable
    }
    this.requestTimes.push(Date.now());
    if (this.throttleNext > 0) {
      this.throttleNext--;
      res.writeHead(429, { 'retry-after': '1' });
      return res.end();
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const m = req.url!.match(/^\/sobjects\/(Contact|Account)\/(?:Portal_Id__c\/)?([^/]+)$/);
      if (req.method !== 'PATCH' || !m) return res.writeHead(404).end();
      const [, type, key] = m;
      const fields = JSON.parse(body || '{}');
      const isUpsert = req.url!.includes('Portal_Id__c');
      let id = key;
      if (isUpsert) {
        const existing = [...this.records].find(([, r]) => r.portalId === key);
        id = existing ? existing[0] : (type === 'Contact' ? '003' : '001') + 'FAKE' + ++this.seq;
        if (!existing) this.records.set(id, { type, fields: {}, portalId: key });
      }
      const rec = this.records.get(id);
      if (!rec) return res.writeHead(404).end('{"error":"NOT_FOUND"}');
      Object.assign(rec.fields, fields);
      res.writeHead(isUpsert ? 201 : 204, { 'content-type': 'application/json' }).end(isUpsert ? JSON.stringify({ id }) : '');
      // Salesforce then notifies us, as it does for any change. This is the echo.
      this.emit({
        eventId: `evt_sf_${++this.seq}`,
        recordId: id,
        objectType: (type === 'Account' ? 'Customer' : 'Contact') as ObjectType,
        occurredAt: new Date().toISOString(),
        changedBy: INTEGRATION_USER,
        changedFields: fields,
        changeType: isUpsert ? 'create' : 'update',
        portalId: rec.portalId,
      });
    });
  }

  /** A sales user edits in Salesforce. */
  async salesEdit(w: Webhook) {
    const rec = this.records.get(w.recordId) ?? { type: w.objectType === 'Customer' ? 'Account' : 'Contact', fields: {} };
    Object.assign(rec.fields, w.changedFields);
    this.records.set(w.recordId, rec);
    return this.emit(w);
  }

  /** Deliver a webhook (also used to replay duplicates and late events). */
  async emit(w: Webhook) {
    const body = JSON.stringify(w);
    try {
      const r = await fetch(this.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature': sign(this.secret, body) },
        body,
      });
      return r.json();
    } catch {
      return { error: 'our endpoint unreachable' };
    }
  }
}
