// design.md §7, web role: a portal save updates the record, writes history and
// upserts the outbox row in ONE transaction.
import { Store, nextId } from './store';
import { applyField, meta } from './rules';
import { FIELDS, ObjectType } from './types';

export interface PortalEdit {
  portalId?: string; // omit to create
  objectType: ObjectType;
  changedFields: Record<string, string>;
}

/**
 * `actor` comes from the authenticated session, never from the request body.
 * `now` is the database commit time (Postgres now()); injectable for the demo.
 */
export function portalSave(store: Store, edit: PortalEdit, actor: string, now = () => new Date()) {
  for (const f of Object.keys(edit.changedFields))
    if (!FIELDS[edit.objectType].includes(f)) throw new Error(`field out of scope: ${f}`);

  return store.tx((s) => {
    const ts = now().toISOString();
    const eventId = `pe_${nextId(s)}`;
    let rec = edit.portalId ? s.records[edit.portalId] : undefined;
    if (edit.portalId && !rec) throw new Error('unknown record');
    if (!rec) {
      rec = { portalId: `p_${nextId(s)}`, sfId: null, objectType: edit.objectType, fields: {}, fieldMeta: {}, version: 0 };
      s.records[rec.portalId] = rec;
    }

    const changed: string[] = [];
    for (const [field, value] of Object.entries(edit.changedFields)) {
      const c = applyField(s, rec, field, value, meta(ts, 'portal', actor, eventId));
      if (c.outcome === 'applied') changed.push(field);
    }

    if (changed.length) {
      // One pending row per record: merge field names into it if it exists.
      const pending = s.outbox.find((o) => o.portalId === rec!.portalId && o.status === 'pending');
      if (pending) pending.fields = [...new Set([...pending.fields, ...changed])];
      else
        s.outbox.push({
          id: nextId(s),
          portalId: rec.portalId,
          op: rec.sfId ? 'update' : 'create',
          fields: changed,
          status: 'pending',
          attempts: 0,
          nextAttemptAt: 0,
        });
    }
    return { portalId: rec.portalId, eventId, ts, changed };
  });
}
