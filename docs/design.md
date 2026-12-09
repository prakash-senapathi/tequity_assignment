# Two-way sync of customer and contact records — design

Audience: a Tequity engineer who was not on the call and has to build this.
Our side only. Salesforce stays as it is.

---

## 1. Assumptions and open questions

Full table with "what changes if the answer is the other way": [assumptions.md](assumptions.md). The ones the design rests on:

- **Peak 50 edits/s: 40/s Salesforce, 10/s portal. Quiet hour ~1/s.** (Q1)
- **Webhooks carry changed fields only.** A full record is diffed against our copy first. (Q2)
- **Assumed Salesforce APIs beyond create/update:** query by `SystemModstamp`, field history objects, upsert by external ID `Portal_Id__c`. (Q3, Q10)
- **Portal edit time = Postgres `now()` at commit; actor = session user.** (Q5)
- **Clocks within 2 s.** (Q6)
- **A dedicated integration user** makes our API calls. (Q7)
- **Webhooks are HMAC-signed.** (Q8)

Most important open question for the client: **Q3** (can we read changes and their history after an outage?). Without it, "no lost change" cannot be met for Salesforce edits made during an outage.

Fields in scope: Customer `name, status, owner`; Contact `fullName, phone, email, city, owner, customerId`.

---

## 2. Systems, who calls whom, the boundary

```
 Sales user                                   Finance / CS user
     │                                               │ HTTPS (session auth)
     ▼                                               ▼
 Salesforce ──(A) webhook, HTTPS POST──►  ┌──────────────── sync service (one Node process type) ───┐
     ▲                                    │ webhook endpoint   portal API     outbound worker       │
     │                                    │      │                │                 ▲    │         │
     │                                    │      └──── 1 txn ─────┴──► Postgres ◄───┘    │         │
     │                                    │                 records, field_changes,      │         │
     │                                    │                 inbound_events, outbox       │         │
     └────────(B) record API, HTTPS, ≤70 req/s ◄─────────────────────────────────────────┘         │
                                          │ catch-up job ──(B) query changed records──► same inbound path
                                          └─────────────────────────────────────────────────────────┘
```

**Decision: one service, deployed as two roles** (web role: webhook endpoint + portal API; worker role: outbound worker + catch-up job). They share code, not memory. **What crosses the boundary between them is rows in Postgres**, nothing else: the web role inserts `outbox` rows, the worker reads them. This is why a restart loses nothing: there is no in-memory queue.

Why not a queue such as Kafka: a portal save must update the record and enqueue the call atomically. Postgres and Kafka cannot share a transaction. The outbox table gives that atomicity, lets us merge pending edits per record, and our peak (10 outbound msgs/s) is small. Revisit above ~1,000 edits/s or if a second consumer appears.

**Network boundary:** the public internet, HTTPS only, in two directions.

### Interface (A): Salesforce → us

`POST /webhooks/salesforce`, header `X-Signature: hex(HMAC-SHA256(secret, rawBody))`.

```json
{
  "eventId": "evt_1001",
  "recordId": "0031A00000Abc",
  "objectType": "Contact",
  "occurredAt": "2026-11-02T11:30:04.000Z",
  "changedBy": "sales.user@client.example",
  "changedFields": { "phone": "+919876543210" },
  "changeType": "update",
  "systemModstamp": "2026-11-02T11:30:04.120Z",
  "portalId": null
}
```

Added fields: `changeType` (`create`/`update`, so creates are explicit); `systemModstamp` (optional tie-break); `portalId`, the value of Salesforce's `Portal_Id__c` external-ID field, so the echo of our own create can be matched even if it arrives before the worker has stored the new Salesforce id (without it, that echo would create a duplicate record). Responses: `200` accepted, including duplicates; `400` bad shape; `401` bad signature; `503` database down (Salesforce may retry).

### Interface (B): us → Salesforce

- `PATCH /sobjects/{Contact|Account}/{id}` with the fields to set. Update.
- `PATCH /sobjects/{type}/Portal_Id__c/{portalId}` upsert by external ID. Create (idempotent on retry). *Assumed.*
- `GET /query?q=... WHERE SystemModstamp > :t` and the `ContactHistory`/`AccountHistory` objects. Catch-up only. *Assumed.*
- Responses we handle: `2xx` done; `429` and `503` slow down and keep the work; `5xx`/timeout retry; `400` failed, alert; `404` failed, alert.

### Interface (C): portal user → us

`PATCH /portal/records/{type}/{id}` with `{ "changedFields": {...}, "loadedVersion": 17 }`. Actor from the session. Time from the database.

---

## 3. Subproblems, in build order

Order rule: first whatever loses data silently, last whatever only costs time.

1. **Which value is current, and how history is kept.** Every rule below calls it. If it is wrong, the finance user's city is lost when sales changes the phone, and nobody notices. Riskiest. Built and tested first.
2. **Record identity.** Map Salesforce ID ↔ portal ID; idempotent creates from both sides. A wrong answer here makes duplicate customers, which are expensive to merge later.
3. **Inbound: duplicates and out-of-order webhooks.** Needs (1).
4. **Loop prevention.** Needs (3). If wrong, every edit bounces and eats the rate limit.
5. **Durable outbound: outbox, rate limiter, back-off.** The pattern is well known; it is the 30-second and the restart requirement.
6. **Outage: drain and catch-up.** Builds on (5) and (3).
7. **Observability.**

Components appear only when a subproblem needs them: per-field metadata (1), `records.sf_id` + Salesforce's `Portal_Id__c` (2), `inbound_events` (3), the integration user check (4), `outbox` + rate limiter (5), `sync_state` + catch-up job (6).

---

## 4. Data we store (Postgres)

```sql
-- current values, one row per record; per-field version metadata in jsonb
records (
  portal_id     uuid primary key,
  sf_id         text unique,            -- null until Salesforce has it
  object_type   text not null,          -- 'Contact' | 'Customer'
  fields        jsonb not null,         -- {"phone": "+91...", "city": "Noida"}
  field_meta    jsonb not null,         -- {"city": {"ts": "...", "source": "portal",
                                        --   "actor": "finance.user@...", "eventId": "pe_..."}}
  version       bigint not null         -- +1 per applied change, for the portal form
);

-- append-only history: every edit we ever saw, winning or not
field_changes (
  id bigserial primary key, portal_id uuid, field text,
  old_value text, new_value text,
  ts timestamptz, source text,          -- 'salesforce' | 'portal' | 'catchup'
  actor text, event_id text,
  outcome text,                         -- 'applied' | 'superseded' | 'echo' | 'duplicate'
  recorded_at timestamptz default now()
);                                       -- partition by month

inbound_events (event_id text primary key, received_at timestamptz);   -- dedupe

outbox (
  id bigserial primary key,
  portal_id uuid not null,
  op text,                               -- 'create' | 'update'
  fields text[] not null,                -- names only; values read at send time
  status text,                           -- 'pending' | 'in_flight' | 'done' | 'failed'
  attempts int default 0,
  next_attempt_at timestamptz,
  last_error text
);
create unique index one_pending_per_record on outbox(portal_id) where status = 'pending';

sync_state (object_type text primary key, last_seen_modstamp timestamptz);
```

Size: 5,000,000 records × ~1 KB ≈ 5 GB for `records`. History at peak 50 edits/s is under 4.3 M rows/day at the absolute peak, realistically ~1 M/day.

---

## 5. Rule when both sides change the same record (the core rule)

**Versioning is per field, not per record.** Each field stores `(ts, source, eventId)`.

An incoming change to field `f` with `(ts, source, eventId)` **wins** if:

```
ts > stored.ts
or (ts == stored.ts and source == 'salesforce' and stored.source == 'portal')
or (ts == stored.ts and source == stored.source and eventId > stored.eventId)
```

- **Webhook: `ts` = `occurredAt`.** (Optional tie-break: `systemModstamp`.)
- **Portal save: `ts` = Postgres `now()` in the save transaction, actor = session user.** The `editedBy` in the request body is ignored.
- Winner: field value and `field_meta` updated, history row `applied`.
- Loser: **history row `superseded`**, value unchanged. Nothing is dropped.

Consequences:
- **Different fields of one record:** each field compares independently, so both edits survive. This is the brief's scenario: finance sets city (portal, 11:31), sales sets phone (Salesforce, 11:35). Phone compares against phone's metadata, city is never touched. Both visible, both in history.
- **Same field, both sides:** the later time wins, the other is kept in history as `superseded`.
- **Same field, two portal users:** the later commit wins. The form's `loadedVersion` lets the UI tell the second user "city was changed by X at T". Only the current value goes to Salesforce.
- **Tie on the same millisecond from different sides:** Salesforce wins. Arbitrary but deterministic, and Salesforce is where most edits happen.

---

## 6. Inbound path (webhook → Postgres)

1. Verify `X-Signature` against the raw body. Fail → `401`.
2. Validate shape: known `objectType`, `changedFields` only has in-scope fields, `occurredAt` parses. Fail → `400`. Unknown extra fields are ignored and logged.
3. `BEGIN`.
4. `INSERT INTO inbound_events(event_id) ON CONFLICT DO NOTHING`. **0 rows → duplicate:** `COMMIT`, return `200`. Nothing else happens.
5. Find the record by `sf_id` with `SELECT ... FOR UPDATE` (row lock: two webhooks for one record apply in turn). Not found, but `portalId` names one of our records → set its `sf_id` (the echo of our own create beat the worker). Still not found → create it.
6. If the payload is a full record (`fullRecord: true`, Q2): drop fields equal to the current value, because they did not change. In a changed-fields payload (our assumption) every field goes to the rule, so history keeps every fact.
7. If `changedBy` is the integration user: every field gets a `field_changes` row with outcome `echo`, nothing is applied (§8). Otherwise, for each field, run the rule in §5 and write `field_changes` rows.
8. **No outbox write. Ever.** (§8)
9. `COMMIT`, return `200`.

Latency: one transaction, single-digit milliseconds. The record is visible in the portal as soon as it commits.

---

## 7. Outbound path (portal save → Salesforce)

**Web role, on save:** one transaction:
1. Lock the record. Apply each field with §5 using `ts = now()`, actor from the session.
2. Write `field_changes` rows.
3. **Upsert the outbox row:** if a `pending` row exists for the record, add the field names to it (merge); otherwise insert one. `op = create` if the record has no `sf_id`.
4. `COMMIT`. The user sees their value immediately.

**Worker role, in a loop:**
1. Claim rows: `UPDATE outbox SET status='in_flight' WHERE id IN (SELECT id FROM outbox WHERE status='pending' AND next_attempt_at <= now() ORDER BY id LIMIT 50 FOR UPDATE SKIP LOCKED)`. Several workers can run; each record has at most one pending row, so per-record order holds.
2. For each row, take a permit from the **rate limiter: at most 80 calls in any sliding 1,150 ms window** (≈ 70 calls/s; the 150 ms covers network jitter, see §9) (a shared counter in Redis or Postgres when there are several workers). Every call counts, retries and catch-up queries included. Not a token bucket: a bucket with burst 80 can let 160 calls into one sliding second.
3. Read **current** values of the listed fields from `records`. (Values are not stored in the outbox. If a newer Salesforce value arrived meanwhile, we send that, so we never overwrite Salesforce with something older.) Skip fields whose current `source` is `salesforce`, because Salesforce already has them.
4. Call (B). Contact with a customer that has no `sf_id` yet: wait; it is retried after the customer's create.
5. Result:
   - `2xx`: `done`. For a create, store the returned `sf_id`.
   - `429` / `503`: put the row back to `pending` with back-off and **halve the bucket rate** for 30 s (respect `Retry-After` if sent). Work is kept.
   - Other `5xx`, timeout, connection refused: `pending`, `attempts+1`, `next_attempt_at = now() + min(2^attempts, 300) s ± 20%`.
   - `400` / `404`: `failed`, alert. The value stays in the portal.
6. A sweeper resets `in_flight` rows older than 60 s to `pending` (worker crashed mid-call). That can resend a call: safe, because update sets absolute values and create is an upsert by `Portal_Id__c`.

**30-second target in normal running:** poll every 500 ms + one call (~300 ms) ≈ **1 s p50**, a few seconds p99. Steady state needs 10 req/s of a ~70 req/s budget.

---

## 8. Duplicate, out-of-order, and the loop

**Duplicate webhook.** `inbound_events.event_id` is the primary key, inserted **in the same transaction** as the apply. A second delivery finds it and returns 200 with no effect. If the first delivery's transaction rolled back, the key is not there, and the retry applies normally.

**Older webhook after a newer one.** The per-field rule (§5) compares `occurredAt` with the field's stored `ts`. Older → not applied, `field_changes` row with outcome `superseded`. So the later phone stays current, and the earlier phone and its actor are still on record. A different field in the same late webhook can still win, because comparison is per field.

**Loop.** Two rules:
1. **Only portal saves write to the outbox. The inbound path never does.** That alone ends any loop: a value from Salesforce is never sent back to Salesforce.
2. **Any webhook with `changedBy` = integration user is an echo**: recorded with outcome `echo`, never applied. The integration user only writes values that came from us, so we already hold them with the real actor and time.
   - Why not "applied if newer" like other webhooks: the echo's `occurredAt` is Salesforce's time for *our* write, which is later than our commit. Race: portal sets city=A (t1), we send A, Salesforce stamps it t2; portal sets city=B at t3 < t2; then A's echo arrives. Comparing times would let the stale A (t2) overwrite B (t3). Comparing values would not catch it either, because A ≠ B.
   - Found while writing the demo; the first draft of this rule was "integration user **and** value equals ours", which has this hole.

**The same change under two event ids.** After an outage the catch-up job (§9) imports a Salesforce edit as `sfhist:<id>`; if the real webhook for that edit then arrives late as `evt_<id>`, the eventId dedupe cannot see it. Rule: if history already holds a row for the same record, field, new value, `ts` and actor, the new row gets outcome **`duplicate`** and is not applied. One fact, recorded once as a change; the copy stays visible for audit. (In Postgres: an index on `field_changes(portal_id, field, ts)`.)

---

## 9. The 6-hour Salesforce outage

**What is on disk:** every portal edit made during the outage is an `outbox` row in Postgres (committed with the edit). Restarting the worker loses nothing; rows in `in_flight` are reset by the sweeper.

**During the outage:** calls fail with connection errors → exponential back-off, capped at 300 s per row. After 10 consecutive failures the **circuit breaker opens**: the worker sends nothing except **one probe every 30 s**, using the oldest pending row even if its back-off has not expired. 6 h ÷ 30 s = 720 probe calls for the whole outage.

**Recovery:** the first probe that gets any HTTP answer **closes the breaker and sets every pending row due now**. Without that step, rows backed off to the 300 s cap would hold the drain back by up to 5 minutes. (Found while tracing the code; the first version kept the breaker open until a timer expired and left rows on their back-off.) The drain therefore starts at most one probe interval (30 s) after Salesforce is back.

**Backlog arithmetic (outbound):**

```
portal edits in 6 h      = 10 edits/s × 6 × 3,600 s           = 216,000 edits
merged per record (50%)  = 216,000 × 0.5                       = 108,000 calls
send rate                = 80 calls per 1.15 s window          ≈ 70 calls/s
drain rate               = 70 calls/s − 10 calls/s still arriving = 60 calls/s net
drain time               = 108,000 ÷ 60 = 1,800 s              = 30 minutes
worst case, no merging   = 216,000 ÷ 60 = 3,600 s              = 60 minutes
plus start-up            ≤ one probe interval                   ≤ 0.5 minutes
```

Why 80 per 1.15 s and not 100 per 1 s: 20 calls of headroom for catch-up queries, retries after 429, and other integrations on the same Salesforce org; the extra 150 ms is because Salesforce counts calls when they arrive, and network jitter can squeeze calls we sent 1,000 ms apart into less than a second at their end (the demo caught this: 6 arrivals in one second at a cap of 5 before the margin). Merging assumes edits concentrate on records being worked on that day; the 60-minute line is the bound.

**Inbound (webhooks lost during the outage):** the catch-up job.
1. `sync_state.last_seen_modstamp` per object.
2. When Salesforce answers again (or every 15 minutes regardless), query records with `SystemModstamp > last_seen − 5 min` (overlap for skew), 2,000 per page. *Assumed API.*
3. For those records, read field history in the window. *Assumed API.*
4. Each history row becomes a synthetic event `eventId = "sfhist:" + historyRowId`, `occurredAt = CreatedDate`, `changedBy = CreatedBy`. It goes through §6: same dedupe, same per-field rule, same history. Running it twice is harmless (same `sfhist:` id). A late real webhook for the same edit is caught by the same-fact rule in §8 and recorded as `duplicate`.
5. Advance `last_seen_modstamp` after the batch commits.

Cost: 40 edits/s × 21,600 s = 864,000 Salesforce edits. If they touch ~150,000 records: 150,000 ÷ 2,000 = 75 query pages + ~75 history pages = **~150 calls**, about two seconds of budget. The drain time above stands.

Fallback if the assumed APIs do not exist: nightly full scan, 5,000,000 ÷ 2,000 = 2,500 calls ÷ 70 calls/s ≈ 36 s; recovers values with actor "unknown (reconciliation)". Listed as a known gap.

**Ordering during the drain:** if a Salesforce user changed the same field during the outage, catch-up applies that change with its real `occurredAt`. Since the worker reads current values at send time (§7 step 3), we never push the older portal value over it.

---

## 10. Three numbers to watch

| Metric | Normal | Page someone when |
|---|---|---|
| **Age of oldest `pending` outbox row** | < 5 s | > 30 s for 5 min (we are missing the target) |
| **Share of Salesforce calls answered 429 / 5xx / timeout** | < 1% | > 5% for 10 min, or any `failed` row (needs a human) |
| **Webhook lag: commit time − `occurredAt`, p99** | < 2 s | > 20 s for 5 min, or no webhooks for 30 min in business hours (Salesforce stopped sending) |

---

## 11. Left out this weekend

Deletes and merges; login screens and UI; a second region; load test against real Salesforce; Composite API batching; history retention and partition jobs; secret rotation; the full-scan fallback job; PII handling in history; field-level validation matching Salesforce picklists.

## 12. Alternatives considered

- **Kafka in front of both paths.** Rejected: no atomic write with Postgres (or the portal user would not see their own save), conflict rule still needs Postgres, cannot merge per record, cannot run in a Node-only demo. Revisit at > 1,000 edits/s.
- **Record-level last-write-wins.** Rejected: the phone edit would erase the city edit, the brief's own scenario.
- **Storing values in the outbox.** Rejected: an older queued value could overwrite a newer Salesforce value after an outage.

## 13. How the demo maps to this design

| Design | Demo (`src/`) |
|---|---|
| Postgres tables | `store.ts`: JSON file, written to a temp file then renamed per transaction (stands in for a committed Postgres transaction) |
| Webhook endpoint | `inbound.ts` + HTTP server in `service.ts` |
| Portal save | `portal.ts` |
| Outbound worker, rate limiter | `worker.ts`, `rateLimiter.ts` |
| Salesforce | `fakeSalesforce.ts`: HTTP server that can be switched down, return 429, and send webhooks for our writes |
| Sweeper (60 s) | `worker.ts` `tick()`; demo scenario 9 |
| Same-fact `duplicate` rule | `rules.ts` `applyField()`; demo scenario 4 |

Differences between the demo and this design, on purpose:

- **Poll interval:** 100 ms in the demo (design: 500 ms) so the scenarios run fast.
- **Cap:** 5 per 1.15 s in the demo (`CAP` env var), 80 per 1.15 s in production. The code enforces whatever it is given.
- **Breaker probe:** 1 s in the demo (design: 30 s). Back-off cap is the production 300 s in scenario 8.
- **Locks:** the demo serialises transactions in one process; Postgres uses `SELECT ... FOR UPDATE` and `SKIP LOCKED`.

**Design only, not in the demo:**

- **Catch-up job (§9).** It depends on the assumed Salesforce APIs (query by `SystemModstamp`, field history). The demo shows the rule it relies on: a replayed `sfhist:` event is recorded as `duplicate` (scenario 4).
- **`loadedVersion` warning for two portal users (§5, Q4).** The conflict itself is handled (later commit wins, both in history); the UI warning is portal work, out of scope with the UI.
- **Webhook-signature failure path** is in the code (`401`) but no scenario sends a bad signature.
- **Customer-before-contact hold (§7 step 4)** is in `worker.ts` without a scenario.
