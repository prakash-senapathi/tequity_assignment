// design.md §6 and §8: webhook -> store. Never writes to the outbox (loop rule 1).
import crypto from 'node:crypto';
import { Store, findBySfId, nextId } from './store';
import { applyField, meta } from './rules';
import { FIELDS, INTEGRATION_USER, RecordRow, Webhook } from './types';

export type InboundResult =
  | { status: 200; result: 'duplicate' | 'processed'; outcomes?: Record<string, string> }
  | { status: 400 | 401; error: string };

export const sign = (secret: string, body: string) =>
  crypto.createHmac('sha256', secret).update(body).digest('hex');

export function verifySignature(secret: string, body: string, signature: string | undefined): boolean {
  if (!signature) return false;
  const a = Buffer.from(sign(secret, body));
  const b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function validate(w: any): string | null {
  if (!w || typeof w.eventId !== 'string' || typeof w.recordId !== 'string') return 'missing ids';
  if (!(w.objectType in FIELDS)) return 'unknown objectType';
  if (Number.isNaN(Date.parse(w.occurredAt))) return 'bad occurredAt';
  if (!w.changedFields || typeof w.changedFields !== 'object') return 'missing changedFields';
  const bad = Object.keys(w.changedFields).filter((f) => !FIELDS[w.objectType as keyof typeof FIELDS].includes(f));
  if (bad.length) return `fields out of scope: ${bad.join(',')}`;
  return null;
}

/** Apply one already-verified webhook in a single transaction. */
export function applyWebhook(store: Store, w: Webhook): InboundResult {
  const err = validate(w);
  if (err) return { status: 400, error: err };

  return store.tx((s) => {
    // Dedupe: eventId is the primary key, inserted in the same transaction.
    if (s.inboundEvents[w.eventId]) return { status: 200 as const, result: 'duplicate' as const };
    s.inboundEvents[w.eventId] = new Date().toISOString();

    let rec: RecordRow | undefined = findBySfId(s, w.recordId);
    // Our own create can echo back before the worker stored the new sfId: link by Portal_Id__c.
    if (!rec && w.portalId && s.records[w.portalId]) {
      rec = s.records[w.portalId];
      rec.sfId = w.recordId;
    }
    if (!rec) {
      rec = {
        portalId: `p_${nextId(s)}`,
        sfId: w.recordId,
        objectType: w.objectType,
        fields: {},
        fieldMeta: {},
        version: 0,
      };
      s.records[rec.portalId] = rec;
    }

    const echo = w.changedBy === INTEGRATION_USER; // loop rule 2
    const m = meta(w.occurredAt, 'salesforce', w.changedBy, w.eventId);
    const outcomes: Record<string, string> = {};
    for (const [field, value] of Object.entries(w.changedFields)) {
      // Full-record payload (Q2): a field equal to ours is not a change. Only then skip it;
      // in a changed-fields payload every field is a fact for history (maybe a duplicate).
      if (w.fullRecord && !echo && rec.fields[field] === value && rec.fieldMeta[field]) continue;
      outcomes[field] = applyField(s, rec, field, value, m, echo ? 'echo' : undefined).outcome;
    }
    return { status: 200 as const, result: 'processed' as const, outcomes };
  });
}
