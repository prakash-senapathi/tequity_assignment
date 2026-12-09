// One-command demo: npm run demo
// Runs the brief's scenario plus the four rules against a fake Salesforce.
import fs from 'node:fs';
import path from 'node:path';
import { Store } from './store';
import { Worker } from './worker';
import { FakeSalesforce } from './fakeSalesforce';
import { startWebhookServer } from './service';
import { portalSave } from './portal';
import { Webhook } from './types';

const SECRET = 'demo-secret';
const SVC_PORT = 4100;
const SF_PORT = 4200;
const CAP = Number(process.env.CAP ?? 5); // production: 80 (under Salesforce's 100)
const DATA = path.resolve('data/store.json');
const SF_ID = '0031A00000Abc';

let failures = 0;
const check = (ok: boolean, msg: string) => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(50);
  }
  return false;
}
const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
const title = (s: string) => console.log(`\n=== ${s}`);

async function main() {
  fs.rmSync(path.dirname(DATA), { recursive: true, force: true });
  let store = new Store(DATA);
  const server = await startWebhookServer(store, SVC_PORT, SECRET);
  const sf = new FakeSalesforce(SF_PORT, `http://localhost:${SVC_PORT}/webhooks/salesforce`, SECRET);
  await sf.start();
  const workerOpts = {
    sfBaseUrl: `http://localhost:${SF_PORT}`,
    rate: CAP,
    pollMs: 100,
    maxBackoffMs: 1000,
    breakerProbeMs: 1000,
    log: (m: string) => console.log(`        worker: ${m}`),
  };
  let worker = new Worker(store, workerOpts);
  worker.start();

  const rec = () => store.read((s) => Object.values(s.records).find((r) => r.sfId === SF_ID)!);
  const history = (field: string) => store.read((s) => s.fieldChanges.filter((c) => c.portalId === rec().portalId && c.field === field));

  // ---------------------------------------------------------------- 1
  title('1. Sales user creates a contact in Salesforce -> portal shows it');
  await sf.salesEdit({
    eventId: 'evt_1001', recordId: SF_ID, objectType: 'Contact', occurredAt: iso(-60_000),
    changedBy: 'sales.user@client.example', changeType: 'create',
    changedFields: { fullName: 'Asha Rao', phone: '+919800000000', city: 'Delhi', email: 'asha@acme.example' },
  });
  check(rec()?.fields.fullName === 'Asha Rao', `portal has ${JSON.stringify(rec().fields)}`);

  // ---------------------------------------------------------------- 2
  title('2. Finance user corrects the city in the portal -> Salesforce gets it, echo is NOT sent back');
  portalSave(store, { portalId: rec().portalId, objectType: 'Contact', changedFields: { city: 'Noida' } }, 'finance.user@client.example');
  await waitFor(() => sf.records.get(SF_ID)?.fields.city === 'Noida');
  check(sf.records.get(SF_ID)?.fields.city === 'Noida', 'Salesforce city = Noida');
  await waitFor(() => history('city').some((c) => c.outcome === 'echo'));
  const callsAfterEcho = sf.requestTimes.length;
  await sleep(800);
  check(history('city').some((c) => c.outcome === 'echo'), 'our update came back as a webhook and was recorded as "echo"');
  check(store.read((s) => s.outbox.length) === 1 && sf.requestTimes.length === callsAfterEcho,
    `no new outbox row, no further Salesforce call (outbox rows: ${store.read((s) => s.outbox.length)}, SF calls: ${sf.requestTimes.length})`);
  check(rec().fieldMeta.city.actor === 'finance.user@client.example', 'city still attributed to finance.user, not to the integration user');

  // ---------------------------------------------------------------- 3
  title('3. Sales user changes the phone -> portal shows new phone AND keeps the finance city');
  const phoneEvt: Webhook = {
    eventId: 'evt_1002', recordId: SF_ID, objectType: 'Contact', occurredAt: iso(),
    changedBy: 'sales.user@client.example', changedFields: { phone: '+919876543210' },
  };
  await sf.salesEdit(phoneEvt);
  check(rec().fields.phone === '+919876543210' && rec().fields.city === 'Noida', `phone=${rec().fields.phone} city=${rec().fields.city}`);
  console.log('        who changed what:');
  for (const f of ['phone', 'city'])
    for (const c of history(f)) console.log(`          ${f.padEnd(5)} ${String(c.oldValue).padEnd(14)} -> ${c.newValue.padEnd(14)} by ${c.actor.padEnd(28)} ${c.outcome}`);

  // ---------------------------------------------------------------- 4
  title('4. Duplicate webhook: Salesforce delivers evt_1002 again');
  const before = store.read((s) => s.fieldChanges.length);
  const dup = await sf.emit(phoneEvt);
  check(dup.result === 'duplicate', `endpoint answered ${JSON.stringify(dup)}`);
  check(store.read((s) => s.fieldChanges.length) === before, 'no new history row, no change');
  // Same change under a different eventId, as the outage catch-up job would replay it from field history.
  const replay = await sf.emit({ ...phoneEvt, eventId: 'sfhist:017A000001' });
  check(replay.outcomes?.phone === 'duplicate', `same change via catch-up id sfhist:017A000001 -> outcome "${replay.outcomes?.phone}", value unchanged`);

  // ---------------------------------------------------------------- 5
  title('5. Out of order: an OLDER phone edit arrives after a newer one');
  await sf.emit({ eventId: 'evt_1004', recordId: SF_ID, objectType: 'Contact', occurredAt: iso(10_000),
    changedBy: 'sales.b@client.example', changedFields: { phone: '+91 NEWER' } });
  const late = await sf.emit({ eventId: 'evt_1003', recordId: SF_ID, objectType: 'Contact', occurredAt: iso(5_000),
    changedBy: 'sales.a@client.example', changedFields: { phone: '+91 OLDER' } });
  check(rec().fields.phone === '+91 NEWER', `current phone = ${rec().fields.phone} (late event outcome: ${late.outcomes?.phone})`);
  check(history('phone').some((c) => c.newValue === '+91 OLDER' && c.outcome === 'superseded'), 'older edit kept in history as superseded, with its actor');

  // ---------------------------------------------------------------- 6
  title('6. Salesforce DOWN, portal edit, our process RESTARTS, Salesforce comes back');
  sf.mode = 'down';
  portalSave(store, { portalId: rec().portalId, objectType: 'Contact', changedFields: { email: 'asha.rao@acme.example' } }, 'cs.user@client.example');
  await sleep(1500);
  console.log('        -- killing worker and dropping in-memory state (simulated crash) --');
  worker.stop();
  server.close();
  store = new Store(DATA); // fresh process reads Postgres (here: the file) from disk
  const pending = store.read((s) => s.outbox.filter((o) => o.status !== 'done'));
  check(pending.length === 1 && pending[0].fields.includes('email'),
    `after restart the call is still on disk: ${JSON.stringify(pending.map(({ id, status, fields, attempts }) => ({ id, status, fields, attempts })))}`);
  const server2 = await startWebhookServer(store, SVC_PORT, SECRET);
  worker = new Worker(store, workerOpts);
  worker.start();
  await sleep(1000);
  check(sf.records.get(SF_ID)?.fields.email !== 'asha.rao@acme.example', 'still down: not delivered, still pending');
  console.log('        -- Salesforce back up --');
  sf.mode = 'up';
  await waitFor(() => sf.records.get(SF_ID)?.fields.email === 'asha.rao@acme.example');
  check(sf.records.get(SF_ID)?.fields.email === 'asha.rao@acme.example', 'delivered after recovery');

  // ---------------------------------------------------------------- 7
  title(`7. Rate cap ${CAP} req/s and 429: 20 portal creates, Salesforce throttles the first 2 calls`);
  sf.requestTimes = [];
  sf.throttleNext = 2;
  const t0 = Date.now();
  const ids = Array.from({ length: 20 }, (_, i) =>
    portalSave(store, { objectType: 'Customer', changedFields: { name: `Customer ${i}`, status: 'Active', owner: 'finance' } }, 'finance.user@client.example').portalId);
  await waitFor(() => store.read((s) => ids.every((id) => s.records[id].sfId) && s.outbox.every((o) => o.status === 'done')), 30_000);
  const created = store.read((s) => ids.filter((id) => s.records[id].sfId).length);
  const dupRecords = store.read((s) => Object.values(s.records).length);
  check(created === 20, `20/20 created in Salesforce in ${((Date.now() - t0) / 1000).toFixed(1)} s (${sf.requestTimes.length} calls incl. 2 throttled)`);
  check(sf.maxPerSecond() <= CAP, `max calls in any 1 s window = ${sf.maxPerSecond()} (cap ${CAP})`);
  check(dupRecords === 21, `no duplicates from create echoes: ${dupRecords} records in portal (1 contact + 20 customers)`);

  // ---------------------------------------------------------------- 8
  title('8. Long outage: breaker limits calls to probes; on recovery the drain starts at once');
  worker.stop();
  const PROBE_MS = 1000;
  worker = new Worker(store, { ...workerOpts, maxBackoffMs: 300_000, breakerProbeMs: PROBE_MS }); // production back-off cap
  worker.start();
  sf.mode = 'down';
  const outageIds = Array.from({ length: 12 }, (_, i) =>
    portalSave(store, { objectType: 'Customer', changedFields: { name: `Outage customer ${i}`, status: 'New', owner: 'cs' } }, 'cs.user@client.example').portalId);
  await waitFor(() => worker.breakerOpen, 10_000);
  check(worker.breakerOpen, 'breaker opened after 10 consecutive failures');
  // Fast-forward: after hours down every row has backed off to the 300 s cap.
  store.tx((s) => s.outbox.filter((r) => r.status === 'pending').forEach((r) => (r.nextAttemptAt = Date.now() + 300_000)));
  const refusedBefore = sf.refused;
  await sleep(3 * PROBE_MS + 200);
  const probes = sf.refused - refusedBefore;
  check(probes >= 2 && probes <= 4, `while down for ~3 s: ${probes} calls (one probe per ${PROBE_MS} ms), not a retry storm`);
  console.log('        -- Salesforce back up; every row is still scheduled 300 s out --');
  const tUp = Date.now();
  sf.mode = 'up';
  const firstDelivered = await waitFor(() => store.read((s) => outageIds.some((id) => s.records[id].sfId)), 10_000);
  const startLag = Date.now() - tUp;
  check(firstDelivered && startLag <= PROBE_MS + 500, `drain started ${startLag} ms after recovery (bound: one probe interval), not 300 s`);
  await waitFor(() => store.read((s) => outageIds.every((id) => s.records[id].sfId)), 15_000);
  check(store.read((s) => outageIds.every((id) => s.records[id].sfId)), `all 12 outage edits delivered ${((Date.now() - tUp) / 1000).toFixed(1)} s after recovery at cap ${CAP}/s`);
  check(!worker.breakerOpen, 'breaker closed');

  // ---------------------------------------------------------------- 9
  title('9. Sweeper: a row stuck in_flight (worker hung mid-call) is released while the service keeps running');
  const stuck = portalSave(store, { portalId: rec().portalId, objectType: 'Contact', changedFields: { owner: 'cs.lead' } }, 'cs.user@client.example');
  store.tx((s) => {
    const r = s.outbox.find((o) => o.portalId === stuck.portalId && o.status === 'pending')!;
    r.status = 'in_flight';
    r.claimedAt = Date.now() - 61_000; // claimed 61 s ago by a worker that never came back
  });
  await waitFor(() => sf.records.get(SF_ID)?.fields.owner === 'cs.lead', 5000);
  check(sf.records.get(SF_ID)?.fields.owner === 'cs.lead', 'stuck row released after 60 s and delivered, without a restart');

  worker.stop();
  server2.close();
  await sf.stop();
  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
