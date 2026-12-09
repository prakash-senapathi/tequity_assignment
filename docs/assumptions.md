# Assumptions and open questions

Each line: the question, what I assumed, and what changes if the answer goes the other way.
These are copied into section 1 of [design.md](design.md).

## Questions the brief asks us to close

| # | Question | Assumption | If the answer is the other way |
|---|---|---|---|
| Q1 | Peak and quiet edit rates? | Peak **50 edits/s** total: **40/s from Salesforce, 10/s from the portal**. Quiet hour: ~1 edit/s. | Only portal edits cost Salesforce API calls. Above ~70 portal edits/s we would exceed our ~70 req/s budget (80 per 1.15 s) in steady state and must batch through the Composite API (assumed, up to 25 records per call). |
| Q2 | Webhook: changed fields only, or the full record? | **Changed fields only** (`changedFields`). If a full record arrives, we diff it against our current values and treat only fields that differ as changed. | With full records and no per-field timestamps, a blind apply would overwrite a newer portal value with a stale copy. The diff rule prevents that, but loses the ability to tell "re-sent unchanged" from "changed back". |
| Q3 | Can we ask Salesforce for changes made during the 6-hour outage? | **Yes, assumed.** (a) Query records by `SystemModstamp > T`. (b) Read field history (`ContactHistory`/`AccountHistory`: field, old, new, `CreatedById`, `CreatedDate`). Neither is in the brief's create/update API. | Without (a), changes made in Salesforce during the outage are lost until someone edits the record again. The fallback is a nightly full scan (5,000,000 / 2,000 per query = 2,500 calls), which recovers values but not actors. Without (b) only, we recover current values with actor "unknown (reconciliation)". |
| Q4 | Two portal users edit the same field. What does the other one see, what goes to Salesforce? | Last write (by commit time) wins and both edits stay in history. The form carries the `version` the user loaded; if it is stale, the save still succeeds and the UI shows "changed by X at T". **Only the current value is sent to Salesforce**, once. | If the client wants the second save refused, the portal API returns 409 and the user re-applies. The sync rules do not change. |
| Q5 | What orders a portal edit, given the sample has no time field? | **Time = Postgres `now()` at the commit of the save transaction. Actor = the authenticated session user**, not the `editedBy` field in the request body. | Using a browser-supplied time would let a skewed or malicious client win every conflict. |

## Other questions that would change the design

| # | Question | Assumption | If the answer is the other way |
|---|---|---|---|
| Q6 | How far apart are Salesforce's clock (`occurredAt`) and ours? | Under 2 s; both NTP-synced. We compare them directly. | If skew can be large, cross-side conflicts within that window resolve wrongly. Fix: write our commit time back into a Salesforce field and use `SystemModstamp` from Salesforce for both sides. |
| Q7 | Is there a dedicated Salesforce integration user for our API calls? | **Yes**, `integration@client.example`. Webhooks caused by our own writes carry `changedBy` = that user. | Without it we cannot recognise echoes by actor. The loop rule still holds (webhooks never enqueue outbound calls), but history gets a duplicate "Salesforce" row per portal edit. |
| Q8 | Are webhooks signed? | **Yes**, HMAC-SHA256 of the body with a shared secret in header `X-Signature`. | Without it we must use mutual TLS or an IP allowlist, or anyone could write to our database. |
| Q9 | Does Salesforce retry failed webhooks, and for how long? | It retries for a while, but the brief says some may never arrive. We do not rely on retries. | Nothing changes; the catch-up job covers both cases. |
| Q10 | Can a create be made idempotent? | **Assumed:** a custom external-ID field `Portal_Id__c` and upsert by external ID. | Without it a retried create after a timeout may make a duplicate record. We would have to search by `Portal_Id__c` before every create retry. |
| Q11 | What does the webhook carry for a create? | `changeType: "create"` (field added by us) and the initial field values. | If creates are not marked, we treat an unknown `recordId` as a create. |
| Q12 | Do we get Salesforce's own record version (`SystemModstamp`) in the webhook? | **Added field `systemModstamp`**, optional. Used only as a tie-break. | Ties on `occurredAt` fall back to `eventId` order, which is arbitrary but deterministic. |
| Q13 | Is there a webhook that Salesforce rejects or a value the API rejects (validation rule, picklist)? | API 400 means the outbound row goes to `failed` and alerts; the portal value stays and is flagged. | If the client wants Salesforce to win, we revert the portal field and record a "rejected by Salesforce" history row. |
| Q14 | Can a contact change customer, and must the customer exist first? | Yes, and `customerId` holds a Salesforce Account ID. A portal-created customer must be synced before its contacts; the worker holds a contact whose customer has no Salesforce ID yet. | If cross-object order is not needed, the hold rule can go. |
| Q15 | Does the client already run Kafka? | No. Postgres is the queue (outbox table). | If yes, we keep Postgres as the source and copy outbox rows to Kafka with change-data-capture. |
| Q16 | How long must history be kept? | Forever, append-only. ~50 edits/s peak is under ~1 M rows/day; partition `field_changes` by month. | A retention period would allow pruning, not change the rules. |
