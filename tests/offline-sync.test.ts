import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import {
  acknowledgeOutboxItem,
  enqueueLocalChange,
  listOutbox,
  loadLocalState,
  markOutboxError,
} from "../app/local-store.ts";
import { ACK_VERSION, drainOutbox, validateAck } from "../app/sync-contract.ts";
import type { ConfirmedCommand, OutboxItem, SyncAck } from "../app/sync-contract.ts";

const SPACE_A = "0195f000-0000-7000-8000-000000000001";
const SPACE_B = "0195f000-0000-7000-8000-000000000002";
const AGENT = "0195f000-0000-7000-8000-000000000101";
const PERSON = "0195f000-0000-7000-8000-000000000201";
let serial = 300;

class MemoryStorage implements Storage {
  #values = new Map<string, string>();
  get length() { return this.#values.size; }
  clear() { this.#values.clear(); }
  getItem(key: string) { return this.#values.get(key) ?? null; }
  key(index: number) { return [...this.#values.keys()][index] ?? null; }
  removeItem(key: string) { this.#values.delete(key); }
  setItem(key: string, value: string) { this.#values.set(key, value); }
}

function uuid(): string {
  serial += 1;
  return `0195f000-0000-7000-8000-${serial.toString().padStart(12, "0")}`;
}

function item(spaceId = SPACE_A): OutboxItem {
  const key = uuid();
  const command: ConfirmedCommand = {
    idempotency_key: key,
    proposal: {
      id: uuid(),
      space_id: spaceId,
      agent_assignment_id: AGENT,
      kind: "sale",
      description: "Tomates",
      amount: 4500,
      person: null,
      risk: "amber",
    },
    confirmed_by: PERSON,
  };
  return { id: key, spaceId, command, queuedAt: "2026-01-01T00:00:00.000Z" };
}

function ackFor(queued: OutboxItem): SyncAck {
  const eventId = uuid();
  return {
    protocol_version: ACK_VERSION,
    space_id: queued.spaceId,
    idempotency_key: queued.id,
    accepted_event: {
      id: eventId,
      sequence: 1,
      space_id: queued.spaceId,
      kind: queued.command.proposal.kind,
      amount: queued.command.proposal.amount,
      description: queued.command.proposal.description,
      person: queued.command.proposal.person,
      command_key: queued.id,
    },
    receipt: {
      id: uuid(),
      command_key: queued.id,
      space_id: queued.spaceId,
      ledger_event_id: eventId,
    },
  };
}

type State = {
  activities: Array<{
    receipt: string;
    spaceId: string;
    syncStatus: "queued" | "confirmed" | "error";
    syncError?: string;
    remoteEventId?: string;
  }>;
};

beforeEach(async () => {
  Object.assign(globalThis, { indexedDB, IDBKeyRange });
  Object.assign(globalThis, {
    window: { indexedDB },
    localStorage: new MemoryStorage(),
  });
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase("rutbusiness-local-v1");
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("test database blocked"));
  });
});

test("reload preserves one atomic local activity and its durable outbox command", async () => {
  const queued = item();
  const state: State = { activities: [{ receipt: queued.id, spaceId: queued.spaceId, syncStatus: "queued" }] };
  await enqueueLocalChange(state, queued);

  assert.deepEqual(await loadLocalState<State>(), state);
  assert.deepEqual(await listOutbox(), [queued]);
});

test("mismatched ACK cannot drain the item; a matching retry confirms it atomically", async () => {
  const queued = item();
  await enqueueLocalChange<State>({ activities: [{ receipt: queued.id, spaceId: queued.spaceId, syncStatus: "queued" }] }, queued);
  const mismatched = { ...ackFor(queued), space_id: SPACE_B };

  await assert.rejects(acknowledgeOutboxItem<State>(queued, mismatched as SyncAck), /no corresponde/);
  assert.equal((await listOutbox()).length, 1);

  const ack = ackFor(queued);
  await acknowledgeOutboxItem<State>(queued, ack);
  assert.deepEqual(await listOutbox(), []);
  const reloaded = await loadLocalState<State>();
  assert.equal(reloaded?.activities[0].syncStatus, "confirmed");
  assert.equal(reloaded?.activities[0].remoteEventId, ack.accepted_event.id);
});

test("network failure, timeout, malformed response, and interrupted acknowledgement stay retryable", async () => {
  const queued = item();
  let durable = true;
  let errors = 0;
  const network = await drainOutbox([queued], {
    send: async () => { throw new Error("sin red"); },
    acknowledge: async () => { durable = false; },
    fail: async () => { errors += 1; },
  });
  assert.deepEqual(network, { confirmed: 0, failed: 1 });
  assert.equal(durable, true);

  const timedOut = await drainOutbox([queued], {
    send: async () => { throw new DOMException("timeout", "AbortError"); },
    acknowledge: async () => { durable = false; },
    fail: async () => { errors += 1; },
  });
  assert.deepEqual(timedOut, { confirmed: 0, failed: 1 });

  const malformed = await drainOutbox([queued], {
    send: async () => ({ ok: true }),
    acknowledge: async () => { durable = false; },
    fail: async () => { errors += 1; },
  });
  assert.deepEqual(malformed, { confirmed: 0, failed: 1 });

  const interrupted = await drainOutbox([queued], {
    send: async () => ackFor(queued),
    acknowledge: async () => { throw new Error("proceso interrumpido"); },
    fail: async () => { errors += 1; },
  });
  assert.deepEqual(interrupted, { confirmed: 0, failed: 1 });
  assert.equal(durable, true);
  assert.equal(errors, 4);
});

test("online retry accepts a matching ACK and space queries remain isolated", async () => {
  const queuedA = item(SPACE_A);
  const queuedB = item(SPACE_B);
  await enqueueLocalChange<State>({ activities: [{ receipt: queuedA.id, spaceId: SPACE_A, syncStatus: "queued" }] }, queuedA);
  await enqueueLocalChange<State>({ activities: [
    { receipt: queuedA.id, spaceId: SPACE_A, syncStatus: "queued" },
    { receipt: queuedB.id, spaceId: SPACE_B, syncStatus: "queued" },
  ] }, queuedB);
  assert.deepEqual(await listOutbox(SPACE_A), [queuedA]);
  assert.deepEqual(await listOutbox(SPACE_B), [queuedB]);

  const offline = await drainOutbox([queuedA], {
    send: async () => { throw new Error("offline"); },
    acknowledge: (candidate, ack) => acknowledgeOutboxItem<State>(candidate, ack),
    fail: (candidate, message) => markOutboxError<State>(candidate, message),
  });
  assert.deepEqual(offline, { confirmed: 0, failed: 1 });
  assert.deepEqual(await listOutbox(SPACE_A), [queuedA]);
  assert.equal((await loadLocalState<State>())?.activities[0].syncStatus, "error");

  const result = await drainOutbox([queuedA], {
    send: async (candidate) => ackFor(candidate),
    acknowledge: (candidate, ack) => acknowledgeOutboxItem<State>(candidate, ack),
    fail: (candidate, message) => markOutboxError<State>(candidate, message),
  });
  assert.deepEqual(result, { confirmed: 1, failed: 0 });
  assert.deepEqual(await listOutbox(SPACE_A), []);
  assert.deepEqual(await listOutbox(SPACE_B), [queuedB]);
});

test("ACK validator binds version, workspace, key, event, receipt, and financial payload", () => {
  const queued = item();
  const ack = ackFor(queued);
  assert.equal(validateAck(queued, ack), ack);
  assert.throws(() => validateAck(queued, { ...ack, idempotency_key: uuid() }), /no corresponde/);
  assert.throws(() => validateAck(queued, {
    ...ack,
    accepted_event: { ...ack.accepted_event, amount: ack.accepted_event.amount + 1 },
  }), /evento aceptado/);
});
