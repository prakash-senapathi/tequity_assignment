// Sliding window: never more than `rate` calls in any window of 1,000 ms + marginMs.
// Strict on purpose: a token bucket with burst = rate can allow 2x in a
// sliding second, and the cap counts every call we make, retries included.
// The margin exists because Salesforce counts calls when they ARRIVE: two calls
// sent exactly 1,000 ms apart can arrive 990 ms apart after network jitter.
export class RateLimiter {
  private sent: number[] = [];
  private slowUntil = 0;
  private readonly windowMs: number;

  constructor(private readonly rate: number, marginMs = 150) {
    this.windowMs = 1000 + marginMs;
  }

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
      while (this.sent.length && now - this.sent[0] >= this.windowMs) this.sent.shift();
      if (this.sent.length < this.effectiveRate) {
        this.sent.push(now);
        return;
      }
      await new Promise((r) => setTimeout(r, this.windowMs - (now - this.sent[0]) + 1));
    }
  }
}
