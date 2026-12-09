// design.md §7, worker role: outbox -> Salesforce record API.
import { Store } from './store';
import { RateLimiter } from './rateLimiter';
import { OutboxRow } from './types';

export interface WorkerOptions {
  sfBaseUrl: string;
  rate: number; // requests per second cap we enforce (80 in production)
  pollMs?: number;
  inFlightTimeoutMs?: number; // sweeper: in_flight longer than this goes back to pending (60 s)
  maxBackoffMs?: number;
  breakerProbeMs?: number; // while the breaker is open, one probe per this interval
  log?: (msg: string) => void;
}

const SF_PATH = { Contact: 'Contact', Customer: 'Account' } as const;

export class Worker {
  readonly limiter: RateLimiter;
  private running = false;
  private timer?: NodeJS.Timeout;
  private consecutiveFailures = 0;
  breakerOpen = false;
  private nextProbeAt = 0;
  private log: (m: string) => void;

  constructor(private store: Store, private o: WorkerOptions) {
    this.limiter = new RateLimiter(o.rate);
    this.log = o.log ?? (() => {});
  }

  start() {
    // Restart recovery: anything left in_flight by a dead process goes back to pending.
    // Safe to resend: updates set absolute values; creates are upserts by Portal_Id__c.
    this.store.tx((s) => s.outbox.filter((r) => r.status === 'in_flight').forEach((r) => (r.status = 'pending')));
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      try {
        await this.tick();
      } finally {
        if (this.running) this.timer = setTimeout(loop, this.o.pollMs ?? 200);
      }
    };
    loop();
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
  }

  /** Claim due rows (SELECT ... FOR UPDATE SKIP LOCKED in Postgres) and send them. */
  async tick() {
    const now = Date.now();
    // Sweeper: a row in_flight for too long belongs to a crashed or hung worker; release it.
    // Resending is safe (absolute values; creates are upserts by Portal_Id__c).
    const stuckBefore = now - (this.o.inFlightTimeoutMs ?? 60_000);
    if (this.store.read((s) => s.outbox.some((r) => r.status === 'in_flight' && (r.claimedAt ?? 0) < stuckBefore)))
      this.store.tx((s) =>
        s.outbox
          .filter((r) => r.status === 'in_flight' && (r.claimedAt ?? 0) < stuckBefore)
          .forEach((r) => ((r.status = 'pending'), (r.nextAttemptAt = now), this.log(`sweeper: outbox #${r.id} released`))),
      );
    // Breaker open: send nothing except one probe per breakerProbeMs. The probe takes the
    // oldest pending row even if its back-off has not expired; that is the point of probing.
    if (this.breakerOpen && now < this.nextProbeAt) return;
    const probing = this.breakerOpen;
    const claimed = this.store.tx((s) => {
      const due = s.outbox
        .filter((r) => r.status === 'pending' && (probing || r.nextAttemptAt <= now))
        .filter((r) => !s.outbox.some((x) => x.portalId === r.portalId && x.status === 'in_flight'))
        .slice(0, probing ? 1 : 50);
      due.forEach((r) => ((r.status = 'in_flight'), (r.claimedAt = now)));
      return due.map((r) => ({ ...r }));
    });
    if (probing) this.nextProbeAt = now + (this.o.breakerProbeMs ?? 30_000);
    await Promise.all(claimed.map((r) => this.send(r)));
  }

  private async send(row: OutboxRow) {
    // Read CURRENT values at send time; skip fields Salesforce already owns.
    const plan = this.store.read((s) => {
      const rec = s.records[row.portalId];
      const body: Record<string, string> = {};
      for (const f of row.fields) {
        if (rec.fieldMeta[f]?.source === 'salesforce') continue;
        let v = rec.fields[f];
        if (f === 'customerId' && v?.startsWith('p_')) {
          const cust = s.records[v];
          if (!cust?.sfId) return { hold: true as const };
          v = cust.sfId; // send the Salesforce Account id
        }
        body[f] = v;
      }
      return { rec, body };
    });
    if ('hold' in plan) return this.finish(row, 'pending', 'customer not in Salesforce yet', 1000);
    if (!Object.keys(plan.body).length && row.op === 'update') return this.finish(row, 'done');

    await this.limiter.take();
    const type = SF_PATH[plan.rec.objectType];
    const url =
      row.op === 'create'
        ? `${this.o.sfBaseUrl}/sobjects/${type}/Portal_Id__c/${row.portalId}`
        : `${this.o.sfBaseUrl}/sobjects/${type}/${plan.rec.sfId}`;

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(plan.body),
        signal: AbortSignal.timeout(5000),
      });
    } catch (e) {
      this.noteFailure();
      return this.finish(row, 'pending', `unreachable: ${(e as Error).message}`, this.backoff(row.attempts));
    }

    this.noteReachable(); // any HTTP answer means Salesforce is up again
    if (res.ok) {
      const json: any = await res.json().catch(() => ({}));
      return this.finish(row, 'done', undefined, 0, row.op === 'create' ? json.id : undefined);
    }
    if (res.status === 429 || res.status === 503) {
      this.limiter.slowDown();
      const retryAfter = Number(res.headers.get('retry-after')) * 1000 || this.backoff(row.attempts);
      return this.finish(row, 'pending', `HTTP ${res.status}`, retryAfter);
    }
    if (res.status >= 500) {
      this.noteFailure();
      return this.finish(row, 'pending', `HTTP ${res.status}`, this.backoff(row.attempts));
    }
    return this.finish(row, 'failed', `HTTP ${res.status}: ${await res.text()}`); // 400/404: alert a human
  }

  private noteFailure() {
    if (++this.consecutiveFailures >= 10 && !this.breakerOpen) {
      this.breakerOpen = true;
      this.nextProbeAt = Date.now() + (this.o.breakerProbeMs ?? 30_000);
      this.log('circuit breaker OPEN: one probe per interval, no drain');
    }
  }

  /**
   * Salesforce answered. If we were in outage mode, close the breaker and make every
   * pending row due NOW: rows backed off to the 300 s cap must not delay the drain.
   * The rate limiter still caps the drain speed.
   */
  private noteReachable() {
    this.consecutiveFailures = 0;
    if (!this.breakerOpen) return;
    this.breakerOpen = false;
    const now = Date.now();
    const n = this.store.tx((s) => {
      const rows = s.outbox.filter((r) => r.status === 'pending');
      rows.forEach((r) => (r.nextAttemptAt = now));
      return rows.length;
    });
    this.log(`circuit breaker CLOSED: Salesforce reachable, ${n} pending rows due now`);
  }

  private backoff(attempts: number) {
    const base = Math.min(2 ** attempts * 1000, this.o.maxBackoffMs ?? 300_000);
    return base * (0.8 + Math.random() * 0.4);
  }

  private finish(row: OutboxRow, status: OutboxRow['status'], err?: string, delayMs = 0, sfId?: string) {
    this.store.tx((s) => {
      const r = s.outbox.find((x) => x.id === row.id)!;
      r.status = status;
      r.lastError = err;
      if (status === 'pending') {
        r.attempts++;
        r.nextAttemptAt = Date.now() + delayMs;
        // A save made while this row was in flight created a new pending row; merge it back.
        const twin = s.outbox.find((x) => x.portalId === r.portalId && x.status === 'pending' && x.id !== r.id);
        if (twin) {
          r.fields = [...new Set([...r.fields, ...twin.fields])];
          s.outbox = s.outbox.filter((x) => x !== twin);
        }
      }
      if (sfId) {
        s.records[r.portalId].sfId = sfId;
        // Rows queued as "create" while this create was in flight become updates.
        s.outbox.filter((x) => x.portalId === r.portalId && x.status === 'pending').forEach((x) => (x.op = 'update'));
      }
    });
    if (err) this.log(`outbox #${row.id} ${status}: ${err}`);
  }
}
