import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import {
  ensureFallbackStorageReady,
  ensureLocalStorageReady,
  inspectLocalMigrationStatus,
  LOCAL_DATABASE_NAME,
  LOCAL_FALLBACK_JOURNAL_KEY,
  LOCAL_FALLBACK_KEY,
  LocalUpgradeError,
  canonicalLocalStringify,
  sha256Local,
} from "../app/local-migrations.ts";

const SEED = 73_003;
const SPACE = "0195f000-0000-7000-8000-000000000001";
const AGENT = "0195f000-0000-7000-8000-000000000101";
const PROFILE = "0195f000-0000-7000-8000-000000000201";
const ACTIVITY = "0195f000-0000-7000-8000-000000000301";
const KEY = "0195f000-0000-7000-8000-000000000401";

Object.assign(globalThis, { indexedDB, IDBKeyRange });
Object.defineProperty(globalThis, "window", { configurable: true, value: { indexedDB } });

function deleteDatabase(): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(LOCAL_DATABASE_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("migration test database blocked"));
  });
}

function legacyState(corrupt = false) {
  return {
    activities: [{
      id: ACTIVITY, spaceId: SPACE, agentAssignmentId: AGENT, kind: "sale", description: "Tomates",
      amount: "4500", amountClp: corrupt ? 4_500.5 : 4_500, person: "", paymentMethod: "efectivo",
      createdAt: "2026-01-02T03:04:05.000Z", receipt: KEY, syncStatus: "queued",
    }],
    agents: [{
      id: AGENT, spaceId: SPACE, name: "Caja", role: "Ventas", capabilities: ["record_sales"],
      maxCommandClp: 50_000, maxCommands: 10, syncStatus: "confirmed",
    }],
    agentChanges: [],
    messages: { [`${SPACE}:${AGENT}`]: [{ id: "legacy-message", from: "agent", body: "Memoria local" }] },
  };
}

function legacyOutbox() {
  return {
    id: KEY, spaceId: SPACE, assignmentId: AGENT, queuedAt: "2026-01-02T03:04:05.000Z",
    command: {
      idempotency_key: KEY, confirmed_by: PROFILE,
      proposal: {
        id: ACTIVITY, space_id: SPACE, agent_assignment_id: AGENT, kind: "sale", description: "Tomates",
        amount: 4_500, person: null, payment_method: "efectivo", risk: "amber",
      },
    },
  };
}

function createVersion(version: 1 | 2 | 4, corrupt = false): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(LOCAL_DATABASE_NAME, version);
    request.onupgradeneeded = () => {
      const database = request.result;
      const state = database.createObjectStore("state", { keyPath: "key" });
      const outbox = database.createObjectStore("outbox", { keyPath: "id" });
      outbox.createIndex("spaceId", "spaceId", { unique: false });
      state.put({ key: "current", value: legacyState(corrupt), updatedAt: "2026-01-02T03:04:05.000Z" });
      outbox.put(legacyOutbox());
      if (version >= 2) {
        const meta = database.createObjectStore("meta", { keyPath: "key" });
        meta.put({ key: "drain:profile", profileId: PROFILE, ownerId: null, fence: 7, expiresAt: 0, pending: true });
        meta.put({ key: "backup:last-verified", logicalDigest: "a".repeat(64), counts: { activities: 1 } });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function readLegacyVersion(): Promise<{ version: number; state: unknown; outbox: unknown[] }> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(LOCAL_DATABASE_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const transaction = database.transaction(["state", "outbox"], "readonly");
    const stateRequest = transaction.objectStore("state").get("current");
    const outboxRequest = transaction.objectStore("outbox").getAll();
    const [state, outbox] = await Promise.all([
      new Promise<unknown>((resolve) => { stateRequest.onsuccess = () => resolve(stateRequest.result); }),
      new Promise<unknown[]>((resolve) => { outboxRequest.onsuccess = () => resolve(outboxRequest.result); }),
    ]);
    return { version: database.version, state, outbox };
  } finally {
    database.close();
  }
}

beforeEach(deleteDatabase);
afterEach(deleteDatabase);

test("migration canonical SHA-256 is pinned to WebCrypto", async () => {
  const value = { z: "á".normalize("NFC"), a: [1, true, null] };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalLocalStringify(value)));
  const expected = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  assert.equal(sha256Local(value), expected);
});

test("the localStorage fallback journals atomically without mutating its economic envelope on quota failure", (context) => {
  const envelope = {
    state: legacyState(), outbox: [legacyOutbox()], nextEnqueueOrdinal: 0, coordinators: {},
  };
  class QuotaStorage implements Storage {
    values = new Map<string, string>([[LOCAL_FALLBACK_KEY, JSON.stringify(envelope)]]);
    journalWrites = 0;
    failQuota = true;
    get length() { return this.values.size; }
    clear() { this.values.clear(); }
    getItem(key: string) { return this.values.get(key) ?? null; }
    key(index: number) { return [...this.values.keys()][index] ?? null; }
    removeItem(key: string) { this.values.delete(key); }
    setItem(key: string, value: string) {
      if (key === LOCAL_FALLBACK_JOURNAL_KEY) {
        this.journalWrites += 1;
        if (this.failQuota && this.journalWrites === 2) throw new DOMException("quota", "QuotaExceededError");
      }
      this.values.set(key, value);
    }
  }
  const storage = new QuotaStorage();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  assert.throws(() => ensureFallbackStorageReady(SEED), /cuota.*envelope económico anterior sigue intacto.*seed=/u);
  assert.equal(storage.getItem(LOCAL_FALLBACK_KEY), JSON.stringify(envelope));
  assert.equal(JSON.parse(storage.getItem(LOCAL_FALLBACK_JOURNAL_KEY) ?? "null").state, "prepared");

  storage.journalWrites = 0;
  storage.failQuota = false;
  const committed = ensureFallbackStorageReady(SEED);
  assert.equal(committed.state, "committed");
  assert.equal(committed.before.digest, committed.after?.digest);
  context.diagnostic(`migration seed=${SEED} fallback-version=2→3 boundary=quota`);
});

test("the one migration owner upgrades v1→v2→v3 offline and preserves complete state, scheduler, backup metadata, and FIFO", async (context) => {
  const legacy = await createVersion(1);
  legacy.close();
  let networkCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { networkCalls += 1; throw new Error("network forbidden"); };
  try {
    const current = await ensureLocalStorageReady({ seed: SEED });
    current.close();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(networkCalls, 0);
  const status = await inspectLocalMigrationStatus();
  assert.equal(status.databaseVersion, 3);
  assert.equal(status.state, "committed");
  assert.equal(status.journal?.before.digest, status.journal?.after?.digest);
  assert.deepEqual(status.journal?.before.counts, {
    state_records: 1, activities: 1, confirmed_activities: 0, agents: 1, agent_changes: 0,
    memory_threads: 1, messages: 1, outbox: 1, scheduler_records: 0, backup_metadata_records: 0,
  });
  const migrated = await readLegacyVersion();
  assert.equal((migrated.outbox[0] as { enqueueOrdinal: number }).enqueueOrdinal, 1);
  context.diagnostic(`migration seed=${SEED} version=1→2→3 boundary=commit`);
});

test("v2 migration preserves legitimately durable scheduler and backup metadata in its canonical summary", async () => {
  const legacy = await createVersion(2);
  legacy.close();
  const current = await ensureLocalStorageReady({ seed: SEED });
  current.close();
  const status = await inspectLocalMigrationStatus();
  assert.equal(status.journal?.before.counts.scheduler_records, 1);
  assert.equal(status.journal?.before.counts.backup_metadata_records, 1);
  assert.deepEqual(status.journal?.before, status.journal?.after);
});

for (const fault of ["after_preflight", "after_checkpoint", "during_transform", "before_commit", "quota"] as const) {
  test(`seeded crash boundary ${fault} leaves v2 usable and reports a finite retry state`, async (context) => {
    const legacy = await createVersion(2);
    legacy.close();
    await assert.rejects(
      ensureLocalStorageReady({ seed: SEED, fault, blockedTimeoutMs: 50, now: () => 1_000 }),
      (error) => error instanceof LocalUpgradeError && error.message.includes(`seed=${SEED}`) && error.message.includes("versión=2→3"),
    );
    const status = await inspectLocalMigrationStatus();
    assert.equal(status.databaseVersion, 2);
    assert.equal(status.state, fault === "after_preflight" ? "not-started" : "retryable");
    const prior = await readLegacyVersion();
    assert.equal(prior.version, 2);
    assert.equal(prior.outbox.length, 1);
    assert.equal((prior.state as { value: { activities: unknown[] } }).value.activities.length, 1);
    context.diagnostic(`migration seed=${SEED} version=2→3 boundary=${fault}`);
  });
}

test("response loss after commit is recognized as committed and never reruns the transform", async (context) => {
  const legacy = await createVersion(2);
  legacy.close();
  await assert.rejects(ensureLocalStorageReady({ seed: SEED, fault: "after_commit" }), /después del commit.*seed=/u);
  const status = await inspectLocalMigrationStatus();
  assert.equal(status.state, "committed");
  const reopened = await ensureLocalStorageReady({ seed: SEED + 1 });
  reopened.close();
  assert.equal((await inspectLocalMigrationStatus()).journal?.seed, SEED);
  context.diagnostic(`migration seed=${SEED} version=2→3 boundary=after_commit`);
});

test("corrupt legacy economics fail preflight without accepting a new schema", async (context) => {
  const legacy = await createVersion(2, true);
  legacy.close();
  await assert.rejects(ensureLocalStorageReady({ seed: SEED }), /contrato.*amountClp.*seed=/u);
  assert.equal((await readLegacyVersion()).version, 2);
  assert.equal((await inspectLocalMigrationStatus()).state, "not-started");
  context.diagnostic(`migration seed=${SEED} version=2→3 corrupt=amountClp`);
});

test("a skipped/future local version is a safe downgrade rejection, not a rewrite", async () => {
  const future = await createVersion(4);
  future.close();
  await assert.rejects(
    ensureLocalStorageReady({ seed: SEED }),
    (error) => error instanceof LocalUpgradeError && error.code === "downgrade" && /No se hará un downgrade/u.test(error.message),
  );
  assert.equal((await readLegacyVersion()).version, 4);
});

test("two tabs race finitely and converge on one committed journal", async () => {
  const legacy = await createVersion(2);
  legacy.close();
  const results = await Promise.allSettled([
    ensureLocalStorageReady({ seed: SEED, blockedTimeoutMs: 200 }),
    ensureLocalStorageReady({ seed: SEED + 1, blockedTimeoutMs: 200 }),
  ]);
  for (const result of results) if (result.status === "fulfilled") result.value.close();
  assert.ok(results.some((result) => result.status === "fulfilled"));
  assert.equal((await inspectLocalMigrationStatus()).state, "committed");
});

test("a stale tab gets bounded Spanish close-tab guidance; closing it lets the durable checkpoint finish", async (context) => {
  const staleTab = await createVersion(2);
  await assert.rejects(
    ensureLocalStorageReady({ seed: SEED, blockedTimeoutMs: 20 }),
    (error) => error instanceof LocalUpgradeError && error.code === "blocked" && /Cierra las otras pestañas.*intactos/u.test(error.message),
  );
  // A queued versionchange intentionally prevents a third opener from passing
  // the stale tab, so inspect only after releasing that tab.
  staleTab.close();
  const deadline = Date.now() + 1_000;
  while ((await inspectLocalMigrationStatus()).state !== "committed" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal((await inspectLocalMigrationStatus()).state, "committed");
  context.diagnostic(`migration seed=${SEED} version=2→3 boundary=blocked-timeout`);
});
