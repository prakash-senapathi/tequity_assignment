// Sliding one-second window: never more than `rate` calls in any 1,000 ms.
// Strict on purpose: a token bucket with burst = rate can allow 2x in a
// sliding second, and the cap counts every call we make, retries included.
export class RateLimiter {
  private sent: number[] = [];
  private slowUntil = 0;

  constructor(private readonly rate: number) {}

  /** Current allowed rate: halved for 30 s after Salesforce says slow down. */
  get effectiveRate() {
    return Date.now() < this.slowUntil ? Math.max(1, Math.floor(this.rate / 2)) : this.rate;
  }

  slowDown(ms = 30_000) {
    this.slowUntil = Date.now() + ms;
  }

  async take(): Promise<void> {
    for (;;) {
      const now = Date.now();
      while (this.sent.length && now - this.sent[0] >= 1000) this.sent.shift();
      if (this.sent.length < this.effectiveRate) {
        this.sent.push(now);
        return;
      }
      await new Promise((r) => setTimeout(r, 1000 - (now - this.sent[0]) + 1));
    }
  }
}
