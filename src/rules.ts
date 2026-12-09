// design.md §5: the per-field rule that decides which value is current.
import { FieldChange, FieldMeta, RecordRow, Source } from './types';
import { State, nextId } from './store';

/** Does `incoming` beat `stored` for one field? */
export function wins(incoming: FieldMeta, stored: FieldMeta | undefined): boolean {
  if (!stored) return true;
  const a = Date.parse(incoming.ts);
  const b = Date.parse(stored.ts);
  if (a !== b) return a > b;
  if (incoming.source !== stored.source) return incoming.source === 'salesforce';
  return incoming.eventId > stored.eventId;
}

/**
 * Apply one field change to a record inside a transaction.
 * Always writes a history row; updates the current value only if it wins.
 */
export function applyField(
  s: State,
  rec: RecordRow,
  field: string,
  value: string,
  meta: FieldMeta,
  forceOutcome?: 'echo' | 'duplicate',
): FieldChange {
  // Same change seen twice under different eventIds (a late real webhook after the
  // catch-up job imported it from field history): keep one fact, mark the copy.
  const sameFact = s.fieldChanges.some(
    (c) => c.portalId === rec.portalId && c.field === field && c.newValue === value && c.ts === meta.ts && c.actor === meta.actor,
  );
  if (sameFact && !forceOutcome) forceOutcome = 'duplicate';
  const applied = !forceOutcome && wins(meta, rec.fieldMeta[field]);
  const change: FieldChange = {
    id: nextId(s),
    portalId: rec.portalId,
    field,
    oldValue: rec.fields[field] ?? null,
    newValue: value,
    ts: meta.ts,
    source: meta.source,
    actor: meta.actor,
    eventId: meta.eventId,
    outcome: forceOutcome ?? (applied ? 'applied' : 'superseded'),
  };
  s.fieldChanges.push(change);
  if (applied) {
    rec.fields[field] = value;
    rec.fieldMeta[field] = meta;
    rec.version++;
  }
  return change;
}

export const meta = (ts: string, source: Source, actor: string, eventId: string): FieldMeta => ({
  ts,
  source,
  actor,
  eventId,
});
