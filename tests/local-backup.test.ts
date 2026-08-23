import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, test } from "node:test";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import {
  canonicalStringify,
  createLocalBackup,
  LEGACY_LOCAL_BACKUP_VERSION,
  LEGACY_LOCAL_STATE_SCHEMA_VERSION,
  LOCAL_BACKUP_VERSION,
  isLocalRecoveryTargetEmpty,
  restoreValidatedLocalBackup,
  sha256Canonical,
  validateLocalBackup,
} from "../app/local-backup.ts";
import type { BrowserPersistedState, LocalBackupBundle } from "../app/local-backup.ts";
import { deriveLocalLedgerReport, reportSourceFromBrowserState } from "../app/local-report.ts";
import { enqueueLocalChange, listOutbox, loadLocalState, readLocalRecoverySnapshot } from "../app/local-store.ts";
import type { OutboxItem, SyncAck } from "../app/sync-contract.ts";

const PROFILE = "0195f000-0000-7000-8000-000000000201";
const SPACE = { id: "0195f000-0000-7000-8000-000000000001", name: "Feria del sábado", kind: "negocio" as const };
const OTHER_SPACE = "0195f000-0000-7000-8000-000000000002";
const AGENT = "0195f000-0000-7000-8000-000000000101";
const ACTIVITY = "0195f000-0000-7000-8000-000000000301";
const KEY = "0195f000-0000-7000-8000-000000000401";
const EVENT = "0195f000-0000-7000-8000-000000000501";
const RECEIPT = "0195f000-0000-7000-8000-000000000601";
const DATABASE = "rutbusiness-local-v1";

Object.assign(globalThis, { indexedDB, IDBKeyRange });
Object.defineProperty(globalThis, "window", { configurable: true, value: { indexedDB } });

function deleteDatabase(): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DATABASE);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("IndexedDB quedó bloqueado"));
  });
}

function emptyState(): BrowserPersistedState {
  return {
    activities: [],
    agents: [{
      id: AGENT, name: "Mi ayudante", role: "Ventas", spaceId: SPACE.id,
      capabilities: ["record_sales"], maxCommandClp: 500_000, maxCommands: 100, syncStatus: "confirmed",
    }],
    agentChanges: [],
    messages: { [`${SPACE.id}:${AGENT}`]: [{ id: "welcome-feria", from: "agent", authorName: "Mi ayudante", body: "Hola, trabajemos en este espacio." }] },
  };
}

function queuedFacts(): { state: BrowserPersistedState; outbox: OutboxItem } {
  const state = emptyState();
  state.activities.push({
    id: ACTIVITY, spaceId: SPACE.id, agentAssignmentId: AGENT, kind: "sale", description: "Tomates",
    amount: "4500", amountClp: 4_500, person: "", paymentMethod: "efectivo",
    createdAt: "2026-01-02T03:04:05.000Z", receipt: KEY, syncStatus: "queued",
  });
  const outbox: OutboxItem = {
    kind: "financial", id: KEY, spaceId: SPACE.id, assignmentId: AGENT, queuedAt: "2026-01-02T03:04:05.000Z",
    command: {
      idempotency_key: KEY, confirmed_by: PROFILE,
      proposal: {
        id: ACTIVITY, space_id: SPACE.id, agent_assignment_id: AGENT, kind: "sale", description: "Tomates",
        amount: 4_500, person: null, payment_method: "efectivo", risk: "amber",
      },
    },
  };
  return { state, outbox };
}

function confirmedState(): BrowserPersistedState {
  const state = emptyState();
  const ack: SyncAck = {
    protocol_version: "rutbusiness.sync.ack.v1", space_id: SPACE.id, idempotency_key: KEY,
    accepted_event: {
      id: EVENT, sequence: 1, space_id: SPACE.id, agent_assignment_id: AGENT, kind: "sale", amount: 4_500,
      description: "Tomates", person: null, payment_method: "efectivo", command_key: KEY,
    },
    receipt: {
      id: RECEIPT, command_key: KEY, space_id: SPACE.id, agent_assignment_id: AGENT,
      ledger_event_id: EVENT, kind: "sale", amount: 4_500, payment_method: "efectivo",
    },
  };
  state.activities.push({
    id: ACTIVITY, spaceId: SPACE.id, agentAssignmentId: AGENT, kind: "sale", description: "Tomates",
    amount: "4500", amountClp: 4_500, person: "", paymentMethod: "efectivo", createdAt: "2026-01-02T03:04:05.000Z",
    receipt: KEY, syncStatus: "confirmed", remoteEventId: EVENT, remoteReceiptId: RECEIPT, remoteSequence: 1,
    remoteEvent: ack.accepted_event, remoteReceipt: ack.receipt,
  });
  return state;
}

async function resign(bundle: LocalBackupBundle): Promise<void> {
  const names = ["activities", "agents", "agent_changes", "memory", "outbox", "sequence"] as const;
  bundle.counts = {
    activities: bundle.sections.activities.length,
    agents: bundle.sections.agents.length,
    agent_changes: bundle.sections.agent_changes.length,
    memory_threads: bundle.sections.memory.length,
    messages: bundle.sections.memory.reduce((total, thread) => total + thread.messages.length, 0),
    outbox: bundle.sections.outbox.length,
  };
  for (const name of names) bundle.section_digests[name] = await sha256Canonical(bundle.sections[name]);
  const logical = {
    protocol_version: bundle.protocol_version, canonicalization: bundle.canonicalization, schema_version: bundle.schema_version,
    profile_id: bundle.profile_id, space: bundle.space, counts: bundle.counts, sections: bundle.sections,
  };
  bundle.logical_digest = await sha256Canonical(logical);
  bundle.bundle_digest = await sha256Canonical({
    ...logical, created_at: bundle.created_at, section_digests: bundle.section_digests, logical_digest: bundle.logical_digest,
  });
}

beforeEach(deleteDatabase);
afterEach(deleteDatabase);

test("every supported backup version has a golden fixture and the v1 adapter restores to the current logical schema", async () => {
  const paths = [
    "../fixtures/pwa-backup/rutbusiness.pwa-local-backup.v1.json",
    "../fixtures/pwa-backup/rutbusiness.pwa-local-backup.v2.json",
  ];
  const [legacyContents, currentContents] = await Promise.all(paths.map((path) => readFile(new URL(path, import.meta.url), "utf8")));
  const legacy = await validateLocalBackup(legacyContents, PROFILE, SPACE);
  const current = await validateLocalBackup(currentContents, PROFILE, SPACE);
  assert.equal(legacy.bundle.protocol_version, LEGACY_LOCAL_BACKUP_VERSION);
  assert.equal(legacy.bundle.schema_version, LEGACY_LOCAL_STATE_SCHEMA_VERSION);
  assert.equal(current.bundle.protocol_version, LOCAL_BACKUP_VERSION);
  assert.notEqual(legacy.restoreLogicalDigest, legacy.bundle.logical_digest, "legacy version metadata is adapted explicitly");
  assert.equal(current.restoreLogicalDigest, current.bundle.logical_digest);

  const sourceDigest = await restoreValidatedLocalBackup(legacy, emptyState());
  assert.equal(sourceDigest, legacy.bundle.logical_digest);
  const reexported = await createLocalBackup(PROFILE, SPACE, emptyState(), legacy.bundle.created_at);
  assert.equal(reexported.bundle.logical_digest, legacy.restoreLogicalDigest);
  assert.equal(reexported.bundle.protocol_version, LOCAL_BACKUP_VERSION);
});

test("skipped backup schema pairs and future bundles fail closed before any write", async () => {
  const contents = await readFile(new URL("../fixtures/pwa-backup/rutbusiness.pwa-local-backup.v2.json", import.meta.url), "utf8");
  const skipped = JSON.parse(contents) as Record<string, unknown>;
  skipped.schema_version = LEGACY_LOCAL_STATE_SCHEMA_VERSION;
  await assert.rejects(validateLocalBackup(canonicalStringify(skipped), PROFILE, SPACE), /pareja versión\/esquema.*no se importó nada/u);
  assert.equal(await isLocalRecoveryTargetEmpty(), true);
});

test("browser-local export/import round-trip preserves FIFO facts and the logical digest without network", async () => {
  const facts = queuedFacts();
  await enqueueLocalChange(facts.state, facts.outbox);
  const exported = await createLocalBackup(PROFILE, SPACE, emptyState(), "2026-02-03T04:05:06.000Z");
  assert.match(exported.filename, /^rutbusiness-feria-del-sabado-2026-02-03\.respaldo-local\.json$/u);
  assert.equal(exported.bundle.sections.activities[0].amount_clp, "4500");
  assert.equal(exported.bundle.counts.outbox, 1);

  const validated = await validateLocalBackup(exported.contents, PROFILE, SPACE.id);
  assert.equal(validated.preview.checksum, "correcto");
  await deleteDatabase();
  let networkCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { networkCalls += 1; throw new Error("network forbidden"); };
  try {
    const digest = await restoreValidatedLocalBackup(validated, emptyState());
    assert.equal(digest, exported.bundle.logical_digest);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(networkCalls, 0);
  const restored = await loadLocalState<BrowserPersistedState>();
  assert.equal(restored?.activities[0].amountClp, 4_500);
  assert.equal(restored?.activities[0].paymentMethod, "efectivo");
  assert.equal((await listOutbox())[0].enqueueOrdinal, 1);
  const reexported = await createLocalBackup(PROFILE, SPACE, emptyState(), "2027-01-01T00:00:00.000Z");
  assert.equal(reexported.bundle.logical_digest, exported.bundle.logical_digest, "operational dates do not change the logical digest");
});

test("truncation, corruption, unknown fields, unsupported versions, wrong scope, and traversal-like names fail closed", async () => {
  const exported = await createLocalBackup(PROFILE, SPACE, emptyState(), "2026-02-03T04:05:06.000Z");
  await assert.rejects(validateLocalBackup(exported.contents.slice(0, -20), PROFILE, SPACE.id), /truncado o mal formado/u);
  const corrupted = exported.contents.replace("Hola, trabajemos", "Hola! trabajemos");
  await assert.rejects(validateLocalBackup(corrupted, PROFILE, SPACE.id), /checksum completo/u);
  const unsupported = structuredClone(exported.bundle) as LocalBackupBundle & { protocol_version: string };
  unsupported.protocol_version = "rutbusiness.pwa-local-backup.v9";
  await assert.rejects(validateLocalBackup(canonicalStringify(unsupported), PROFILE, SPACE.id), /versión del formato/u);
  await assert.rejects(validateLocalBackup(exported.contents, "0195f000-0000-7000-8000-000000000202", SPACE.id), /otro perfil/u);
  await assert.rejects(validateLocalBackup(exported.contents, PROFILE, OTHER_SPACE), /otro espacio/u);
  const extra = { ...exported.bundle, session: "secret" };
  await assert.rejects(validateLocalBackup(canonicalStringify(extra), PROFILE, SPACE.id), /campos desconocidos/u);
  const traversal = structuredClone(exported.bundle);
  traversal.space.name = "../Feria";
  await resign(traversal);
  await assert.rejects(validateLocalBackup(canonicalStringify(traversal), PROFILE, SPACE.id), /parece una ruta/u);
});

test("duplicate IDs and resigned amount, payment, and reviewed binding tampering are rejected", async () => {
  const facts = queuedFacts();
  await enqueueLocalChange(facts.state, facts.outbox);
  const exported = await createLocalBackup(PROFILE, SPACE, emptyState(), "2026-02-03T04:05:06.000Z");

  const duplicate = structuredClone(exported.bundle);
  duplicate.sections.activities.push({ ...duplicate.sections.activities[0], local_order: "2" });
  await resign(duplicate);
  await assert.rejects(validateLocalBackup(canonicalStringify(duplicate), PROFILE, SPACE.id), /IDs lógicos duplicados/u);

  const amount = structuredClone(exported.bundle);
  const queued = amount.sections.outbox[0];
  assert.equal(queued.kind, "financial");
  if (queued.kind === "financial") queued.command.proposal.amount_clp = "4501";
  await resign(amount);
  await assert.rejects(validateLocalBackup(canonicalStringify(amount), PROFILE, SPACE.id), /payload económico cambiado/u);

  const payment = structuredClone(exported.bundle);
  payment.sections.activities[0].payment_method = null;
  await resign(payment);
  await assert.rejects(validateLocalBackup(canonicalStringify(payment), PROFILE, SPACE.id), /payment_method|medio de pago/u);

  const reviewed = structuredClone(exported.bundle);
  reviewed.sections.activities[0].description = "Payload cambiado";
  await resign(reviewed);
  await assert.rejects(validateLocalBackup(canonicalStringify(reviewed), PROFILE, SPACE.id), /payload económico cambiado/u);
});

test("accepted-ledger report is digest-equivalent after guarded backup validation and restore", async () => {
  const state = confirmedState();
  const authorizedAgents = state.agents.filter((agent) => agent.spaceId === SPACE.id).map((agent) => ({ id: agent.id, name: agent.name }));
  const reportFor = async (candidate: BrowserPersistedState, outbox: OutboxItem[] = []) => {
    const source = reportSourceFromBrowserState({
      state: candidate, outbox, spaceId: SPACE.id, profileId: PROFILE, authorizedAgents, synthetic: false,
    });
    return deriveLocalLedgerReport({
      spaceId: SPACE.id, synthetic: false, authorizedAgents, ...source,
      filters: {
        dateStart: "2026-01-02", dateEnd: "2026-01-02", timeZone: "UTC",
        paymentMethod: "all", eventType: "all", agentAssignmentId: null,
      },
    });
  };
  const before = await reportFor(state);
  const exported = await createLocalBackup(PROFILE, SPACE, state, "2026-02-03T04:05:06.000Z");
  const validated = await validateLocalBackup(exported.contents, PROFILE, SPACE);
  await restoreValidatedLocalBackup(validated, emptyState());
  const restored = await loadLocalState<BrowserPersistedState>();
  assert.ok(restored);
  const after = await reportFor(restored, await listOutbox());
  assert.equal(after.sourceLedgerDigest, before.sourceLedgerDigest);
  assert.equal(after.logicalDigest, before.logicalDigest);
  assert.deepEqual(after.totals, before.totals);
  assert.deepEqual(after.rows, before.rows);
});

test("confirmed ACK/payment tampering and regressing sequences are rejected even with fresh digests", async () => {
  const state = confirmedState();
  const exported = await createLocalBackup(PROFILE, SPACE, state, "2026-02-03T04:05:06.000Z");
  const ackTamper = structuredClone(exported.bundle);
  const receipt = ackTamper.sections.activities[0].remote_receipt;
  assert.ok(receipt);
  receipt.payment_method = "transferencia";
  await resign(ackTamper);
  await assert.rejects(validateLocalBackup(canonicalStringify(ackTamper), PROFILE, SPACE.id), /recibo remoto|no coincide/u);

  const regression = structuredClone(exported.bundle);
  const second = structuredClone(regression.sections.activities[0]);
  second.local_order = "2";
  second.id = "0195f000-0000-7000-8000-000000000302";
  second.idempotency_key = "0195f000-0000-7000-8000-000000000402";
  if (second.remote_event) {
    second.remote_event.id = "0195f000-0000-7000-8000-000000000502";
    second.remote_event.command_key = second.idempotency_key;
  }
  if (second.remote_receipt && second.remote_event) {
    second.remote_receipt.id = "0195f000-0000-7000-8000-000000000602";
    second.remote_receipt.command_key = second.idempotency_key;
    second.remote_receipt.ledger_event_id = second.remote_event.id;
  }
  regression.sections.activities.push(second);
  await resign(regression);
  await assert.rejects(validateLocalBackup(canonicalStringify(regression), PROFILE, SPACE.id), /secuencias\/ACK.*retroceden/u);
});

test("interrupted transaction and occupied-target failures leave the existing logical state unchanged", async () => {
  const exported = await createLocalBackup(PROFILE, SPACE, emptyState(), "2026-02-03T04:05:06.000Z");
  const validated = await validateLocalBackup(exported.contents, PROFILE, SPACE.id);
  await assert.rejects(restoreValidatedLocalBackup(validated, emptyState(), { conformanceFault: "before_commit" }), /Interrupción de prueba/u);
  assert.equal(await isLocalRecoveryTargetEmpty(), true);
  assert.equal(await loadLocalState(), null);
  assert.deepEqual(await listOutbox(), []);

  const facts = queuedFacts();
  await enqueueLocalChange(facts.state, facts.outbox);
  const before = await readLocalRecoverySnapshot(emptyState());
  await assert.rejects(restoreValidatedLocalBackup(validated, emptyState()), /perfil local ya contiene datos/u);
  const after = await readLocalRecoverySnapshot(emptyState());
  assert.equal(canonicalStringify(after), canonicalStringify(before));
});
