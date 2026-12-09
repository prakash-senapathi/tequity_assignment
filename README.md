# Two-way sync: Salesforce ↔ Tequity portal

Round 1 exercise.

- **Design document:** [docs/design.md](docs/design.md) (start here)
- **Assumptions and open questions:** [docs/assumptions.md](docs/assumptions.md)
- **10-minute walkthrough notes:** [docs/walkthrough.md](docs/walkthrough.md)

## Demo

Needs Node.js 20 or newer. No database or Docker: a JSON file under `data/` stands in for Postgres, and `src/fakeSalesforce.ts` stands in for Salesforce.

```
npm install
npm run demo          # cap 5 req/s so the waiting is visible
CAP=2 npm run demo    # any cap; the worker enforces whatever it is given
npm test              # unit tests for the conflict rule
```

What the demo checks (each prints PASS/FAIL; exit code 1 on any failure):

| # | Scenario | Rule (design.md) |
|---|---|---|
| 1 | Sales creates a contact in Salesforce → it appears in the portal | §6 |
| 2 | Finance changes city in the portal → Salesforce gets it; the echo webhook is recorded, never sent back | §7, §8 loop |
| 3 | Sales changes phone → portal has new phone **and** the finance city; history shows who did each | §5 per-field |
| 4 | Same webhook delivered twice → no effect; same change under a catch-up id → `duplicate` | §8 duplicate |
| 5 | Older webhook after a newer one → newer value stays; older one kept as `superseded` | §8 order |
| 6 | Salesforce down, portal edit, our process restarts, Salesforce back → call delivered | §9 outage |
| 7 | 20 creates, 2 throttled with 429 → all land, never more than CAP calls in any second, no duplicate records | §7 limiter |
| 8 | Long outage: breaker sends one probe per interval; back-off fast-forwarded to 300 s; on recovery the drain starts within one probe interval | §9 recovery |
| 9 | A row stuck in_flight for 60 s (hung worker) is released and delivered without a restart | §7 sweeper |

## Layout

```
src/rules.ts           per-field "which value is current" rule (+ rules.test.ts)
src/store.ts           Postgres stand-in (atomic file write per transaction)
src/inbound.ts         webhook: signature, dedupe, per-field apply, echo rule
src/portal.ts          portal save: apply + history + outbox in one transaction
src/worker.ts          outbox -> Salesforce: rate limit, back-off, 429, restart recovery
src/rateLimiter.ts     max N calls in any sliding second
src/fakeSalesforce.ts  fake record API + webhooks, switchable down / 429
src/service.ts         webhook HTTP endpoint
src/demo.ts            the scenarios above
```
