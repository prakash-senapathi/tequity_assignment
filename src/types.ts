// Shapes mirror the Postgres tables in docs/design.md §4.

export type ObjectType = 'Contact' | 'Customer';
export type Source = 'salesforce' | 'portal';
export type Outcome = 'applied' | 'superseded' | 'echo' | 'duplicate';

export const FIELDS: Record<ObjectType, string[]> = {
  Customer: ['name', 'status', 'owner'],
  Contact: ['fullName', 'phone', 'email', 'city', 'owner', 'customerId'],
};

export interface FieldMeta {
  ts: string; // ISO time: occurredAt for webhooks, commit time for portal saves
  source: Source;
  actor: string;
  eventId: string;
}

export interface RecordRow {
  portalId: string;
  sfId: string | null;
  objectType: ObjectType;
  fields: Record<string, string>;
  fieldMeta: Record<string, FieldMeta>;
  version: number;
}

export interface FieldChange {
  id: number;
  portalId: string;
  field: string;
  oldValue: string | null;
  newValue: string;
  ts: string;
  source: Source;
  actor: string;
  eventId: string;
  outcome: Outcome;
}

export interface OutboxRow {
  id: number;
  portalId: string;
  op: 'create' | 'update';
  fields: string[]; // names only; values are read from records at send time
  status: 'pending' | 'in_flight' | 'done' | 'failed';
  attempts: number;
  nextAttemptAt: number; // epoch ms
  claimedAt?: number; // epoch ms when set in_flight; the sweeper uses it
  lastError?: string;
}

export interface Webhook {
  eventId: string;
  recordId: string;
  objectType: ObjectType;
  occurredAt: string;
  changedBy: string;
  changedFields: Record<string, string>;
  changeType?: 'create' | 'update';
  portalId?: string; // Salesforce's Portal_Id__c external-id field, when set
  fullRecord?: boolean; // true if changedFields holds the whole record, not just the changes
}

export const INTEGRATION_USER = 'integration@client.example';
