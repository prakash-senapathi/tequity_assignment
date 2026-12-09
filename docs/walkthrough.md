# 10-minute walkthrough — speaker notes

Order set by the brief: open questions → diagram → rules → arithmetic. They stop at 10:00.

---

## 0:00–2:00 · Assumptions and open questions

Open on the one question that matters most:

> **Q3: can we ask Salesforce what changed during an outage, with who changed it?** I assumed yes (query by `SystemModstamp` + field-history objects). If not, Salesforce edits made during an outage are lost until the record is edited again; the fallback full scan recovers values but not actors.

Then the rest, one line each (table in `assumptions.md`):

- **Peak 50 edits/s: 40 Salesforce, 10 portal.** Only portal edits cost API calls. Above ~70 portal edits/s we'd need Composite API batching.
- **Webhooks carry changed fields only.** A full record would be diffed first, or a stale copy overwrites newer portal values.
- **Portal edit time = Postgres commit time, actor = session user.** Never the browser clock, never `editedBy` from the body.
- **Two portal users, same field:** later commit wins, both in history, only the current value goes to Salesforce.
- **Clocks within 2 s** across Salesforce and us. If not, cross-side conflicts inside the skew window resolve wrongly.
- **Assumed APIs:** upsert by `Portal_Id__c` (idempotent creates), integration user, HMAC-signed webhooks.

## 2:00–3:30 · Who calls whom

Draw or show §2 of design.md.

- (A) Salesforce → us: webhook, HTTPS POST. Outside the rate cap.
- (B) Us → Salesforce: record API, HTTPS. ≤ 80 calls per 1.15 s.
- **One service, two roles** (web: webhook + portal API; worker: outbound + catch-up). **What crosses between them is rows in Postgres, nothing else.** That is why a restart loses nothing.
- No Kafka: a portal save must update the record and queue the call atomically; one Postgres transaction does that. Revisit above ~1,000 edits/s.

## 3:30–7:00 · The rules

Lead with the riskiest, which is also why it was built first:

1. **Which value is current: per field, not per record.** Each field stores `(ts, source, actor, eventId)`. Newer `ts` wins; tie → Salesforce; then higher eventId. The loser is still written to history as `superseded`. *Show demo scenario 3: phone from sales, city from finance, both survive, history shows both actors.*
2. **Duplicate:** `eventId` primary key inserted in the same transaction as the apply. Plus: the same fact under a different id (catch-up replay vs late real webhook) → outcome `duplicate`.
3. **Out of order:** the per-field `ts` comparison. Older → history only.
4. **Loop:** webhooks **never** write to the outbox; only portal saves do. And any webhook from the integration user is an echo, never applied.
   - *The pushback story:* my first rule was "integration user **and** same value". It fails when the portal edits again before the echo arrives: the stale echo has a newer Salesforce timestamp and would overwrite. Fixed before it shipped.
5. **Outbound:** the worker reads the **current** value at send time, not a queued one, so an old portal value never overwrites a newer Salesforce value after an outage.

## 7:00–9:00 · The 6-hour outage and the arithmetic

- On disk: one outbox row per record with pending changes. Restart-safe; a sweeper releases rows stuck in flight for 60 s.
- During: back-off to 300 s; after 10 failures the breaker allows one probe per 30 s → 720 calls in 6 h.
- Recovery: first answered probe closes the breaker and makes every row due now. *(Second pushback story: the first version left rows on 300 s back-off, 5 minutes of dead time. Demo scenario 8 checks the drain starts in ~100–250 ms.)*

```
216,000 portal edits = 10/s × 21,600 s
108,000 calls        = merged per record (50%)
70 calls/s send      = 80 per 1.15 s
60 calls/s net       = 70 − 10 still arriving
108,000 ÷ 60 = 1,800 s = 30 min      (no merging: 216,000 ÷ 60 = 60 min)
```

- Why 1.15 s: Salesforce counts on arrival; jitter squeezed 6 calls into one second at cap 5 in the demo.
- Inbound side: catch-up job, ~150 calls for 864,000 Salesforce edits. Costs almost nothing.

## 9:00–10:00 · Watch, and what is left out

- Page when: oldest pending outbox row > 30 s for 5 min; Salesforce error/429 share > 5% for 10 min or any `failed` row; webhook lag p99 > 20 s, or no webhooks for 30 min in business hours.
- Left out: deletes, UI, second region, Composite batching, the catch-up job in code (design only; depends on assumed APIs).

---

## If they ask you to run the demo

```
npm install
npm run demo            # cap 5/s
CAP=2 npm run demo      # any cap
```

Likely live changes and where to make them in `src/demo.ts`:

| They ask | What to change |
|---|---|
| Send a duplicate | Scenario 4: `sf.emit(phoneEvt)` again. Any repeat returns `"duplicate"`. |
| Older event after newer | Scenario 5: swap the `occurredAt` offsets; the one with the later time always wins. |
| Restart with Salesforce down | Scenario 6 is exactly that: `sf.mode = 'down'`, new `Store` from disk, new `Worker`. |
| Lower or raise the cap | `CAP=…` env var; check 7 prints the max calls seen in any second. |

## Questions to expect, and short answers

- **Why trust Salesforce's clock against ours?** Assumption Q6. If the skew is real, write our commit time into a Salesforce field and order both sides by `SystemModstamp`.
- **What if the webhook is a full record?** `fullRecord: true` → diff first, so unchanged fields are not treated as edits.
- **What if Salesforce rejects a value (400)?** Row `failed`, alert; the portal keeps the value. Open question Q13: should Salesforce win instead?
- **Several workers?** `SKIP LOCKED` claiming, one in-flight row per record, rate limiter shared via Postgres or Redis.
