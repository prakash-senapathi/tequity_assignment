// Stand-in for Postgres. One JSON file; every transaction rewrites it via
// temp file + rename, so after a crash the file holds the last committed state.
// Transactions are serialised (single process), which plays the role of row locks.
import fs from 'node:fs';
import path from 'node:path';
import { FieldChange, OutboxRow, RecordRow } from './types';

export interface State {
  records: Record<string, RecordRow>; // by portalId
  fieldChanges: FieldChange[];
  inboundEvents: Record<string, string>; // eventId -> receivedAt
  outbox: OutboxRow[];
  seq: number;
}

const empty = (): State => ({ records: {}, fieldChanges: [], inboundEvents: {}, outbox: [], seq: 0 });

export class Store {
  private state: State;

  constructor(private file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : empty();
  }

  /** Run fn against a copy; commit (persist) only if it returns without throwing. */
  tx<T>(fn: (s: State) => T): T {
    const draft: State = structuredClone(this.state);
    const result = fn(draft);
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(draft));
    fs.renameSync(tmp, this.file);
    this.state = draft;
    return result;
  }

  read<T>(fn: (s: Readonly<State>) => T): T {
    return fn(this.state);
  }
}

export const nextId = (s: State) => ++s.seq;

export const findBySfId = (s: Readonly<State>, sfId: string) =>
  Object.values(s.records).find((r) => r.sfId === sfId);
