import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { beforeEach } from "node:test";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import {
  acknowledgeAgentControl,
  acknowledgeDeniedOutboxItem,
  acknowledgeOutboxItem,
  enqueueLocalChange,
  finishDrainPass,
  listOutbox,
  loadLocalState,
  markOutboxError,
  renewDrainLease,
  requestDrainLease,
} from "../app/local-store.ts";
import { agentScopeKey, valuesForAgent } from "../app/agent-scope.ts";
import { SyncDrainScheduler } from "../app/sync-scheduler.ts";
import {
  ACK_VERSION,
  CONTROL_ACK_VERSION,
  describeSyncOutcome,
  drainOutbox,
  fetchJsonWithTimeout,
  RECONCILE_VERSION,
  validateAck,
  validateControlAck,
  validateDenialReceipt,
  validateReconciliation,
} from "../app/sync-contract.ts";
import type { AgentControlAck, AgentControlOutboxItem, ConfirmedCommand, DenialReceipt, FinancialOutboxItem, SyncAck } from "../app/sync-contract.ts";

const SPACE_A = "0195f000-0000-7000-8000-000000000001";
const SPACE_B = "0195f000-0000-7000-8000-000000000002";
const AGENT = "0195f000-0000-7000-8000-000000000101";
const PERSON = "0195f000-0000-7000-8000-000000000201";
let serial = 300;
const contractFixture = JSON.parse(readFileSync(new URL("../fixtures/financial-contract.json", import.meta.url), "utf8")) as {
  economic_case: {
    kind: "sale";
    amount: number;
    payment_method: "efectivo";
    mismatched_payment_method: "transferencia";
    expected_events_after_retry: number;
  };
  malformed_ack_fields: string[];
};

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

function item(spaceId = SPACE_A): FinancialOutboxItem {
  const key = uuid();
  const command: ConfirmedCommand = {
    idempotency_key: key,
    proposal: {
      id: uuid(),
      space_id: spaceId,
      agent_assignment_id: AGENT,
      kind: contractFixture.economic_case.kind,
      description: "Tomates",
      amount: contractFixture.economic_case.amount,
      person: null,
      payment_method: contractFixture.economic_case.payment_method,
      risk: "amber",
    },
    confirmed_by: PERSON,
  };
  return { id: key, spaceId, command, queuedAt: "2026-01-01T00:00:00.000Z" };
}

function ackFor(queued: FinancialOutboxItem): SyncAck {
  const eventId = uuid();
  return {
    protocol_version: ACK_VERSION,
    space_id: queued.spaceId,
    idempotency_key: queued.id,
    accepted_event: {
      id: eventId,
      sequence: 1,
      space_id: queued.spaceId,
      agent_assignment_id: queued.command.proposal.agent_assignment_id,
      kind: queued.command.proposal.kind,
      amount: queued.command.proposal.amount,
      description: queued.command.proposal.description,
      person: queued.command.proposal.person,
      payment_method: queued.command.proposal.payment_method,
      command_key: queued.id,
    },
    receipt: {
      id: uuid(),
      command_key: queued.id,
      space_id: queued.spaceId,
      agent_assignment_id: queued.command.proposal.agent_assignment_id,
      ledger_event_id: eventId,
      kind: queued.command.proposal.kind,
      amount: queued.command.proposal.amount,
      payment_method: queued.command.proposal.payment_method,
    },
  };
}

type State = {
  activities: Array<{
    receipt: string;
    spaceId: string;
    syncStatus: "queued" | "confirmed" | "error" | "denied";
    syncError?: string;
    kind?: "sale" | "credit" | "payment" | "expense";
    amountClp?: number;
    paymentMethod?: "efectivo" | "transferencia" | "otro" | null;
    remoteEventId?: string;
    remoteEvent?: SyncAck["accepted_event"];
    remoteReceipt?: SyncAck["receipt"];
    denialReceipt?: DenialReceipt;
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

test("reload preserves the exact reviewed economics and durable outbox command", async () => {
  const queued = item();
  const state: State = { activities: [{
    receipt: queued.id,
    spaceId: queued.spaceId,
    syncStatus: "queued",
    kind: queued.command.proposal.kind,
    amountClp: queued.command.proposal.amount,
    paymentMethod: queued.command.proposal.payment_method,
  }] };
  await enqueueLocalChange(state, queued);

  assert.deepEqual(await loadLocalState<State>(), state);
  const reloadedOutbox = await listOutbox();
  assert.deepEqual(reloadedOutbox, [{ ...queued, enqueueOrdinal: 1 }]);
  assert.notEqual(reloadedOutbox[0].kind, "agent_control");
  assert.equal(reloadedOutbox[0].command.proposal.amount, 4_500);
  assert.equal(reloadedOutbox[0].command.proposal.payment_method, "efectivo");
});

test("mismatched ACK cannot drain the item; a matching retry confirms it atomically", async () => {
  const queued = item();
  await enqueueLocalChange<State>({ activities: [{ receipt: queued.id, spaceId: queued.spaceId, syncStatus: "queued" }] }, queued);
  const mismatched = { ...ackFor(queued), space_id: SPACE_B };

  await assert.rejects(acknowledgeOutboxItem<State>(queued, mismatched as SyncAck), /no corresponde/);
  assert.equal((await listOutbox()).length, 1);
  const wrongMethod = ackFor(queued);
  wrongMethod.receipt.payment_method = contractFixture.economic_case.mismatched_payment_method;
  await assert.rejects(acknowledgeOutboxItem<State>(queued, wrongMethod), /recibo remoto/);
  assert.equal((await listOutbox()).length, contractFixture.economic_case.expected_events_after_retry);
  assert.equal((await loadLocalState<State>())?.activities[0].syncStatus, "queued");
  assert.ok(contractFixture.malformed_ack_fields.includes("receipt.payment_method"));

  const ack = ackFor(queued);
  await acknowledgeOutboxItem<State>(queued, ack);
  assert.deepEqual(await listOutbox(), []);
  const reloaded = await loadLocalState<State>();
  assert.equal(reloaded?.activities[0].syncStatus, "confirmed");
  assert.equal(reloaded?.activities[0].remoteEventId, ack.accepted_event.id);
  assert.deepEqual(reloaded?.activities[0].remoteEvent, ack.accepted_event);
  assert.deepEqual(reloaded?.activities[0].remoteReceipt, ack.receipt);
});

test("fiado retains a null payment method through command, ACK, and receipt", () => {
  const queued = item();
  queued.command.proposal.kind = "credit";
  queued.command.proposal.person = "Juan";
  queued.command.proposal.payment_method = null;
  const ack = ackFor(queued);
  assert.equal(validateAck(queued, ack).accepted_event.payment_method, null);
  assert.equal(ack.receipt.payment_method, null);
  const silentlyDefaulted = ackFor(queued);
  silentlyDefaulted.accepted_event.payment_method = "efectivo";
  assert.throws(() => validateAck(queued, silentlyDefaulted), /evento aceptado/);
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
  assert.deepEqual(network, { confirmed: 0, failed: 1, pending: 1 });
  assert.equal(durable, true);

  const timedOut = await drainOutbox([queued], {
    send: async () => { throw new DOMException("timeout", "AbortError"); },
    acknowledge: async () => { durable = false; },
    fail: async () => { errors += 1; },
  });
  assert.deepEqual(timedOut, { confirmed: 0, failed: 1, pending: 1 });

  const malformed = await drainOutbox([queued], {
    send: async () => ({ ok: true }),
    acknowledge: async () => { durable = false; },
    fail: async () => { errors += 1; },
  });
  assert.deepEqual(malformed, { confirmed: 0, failed: 1, pending: 1 });

  const interrupted = await drainOutbox([queued], {
    send: async () => ackFor(queued),
    acknowledge: async () => { throw new Error("proceso interrumpido"); },
    fail: async () => { errors += 1; },
  });
  assert.deepEqual(interrupted, { confirmed: 0, failed: 1, pending: 1 });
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
  assert.deepEqual((await listOutbox(SPACE_A)).map((candidate) => candidate.id), [queuedA.id]);
  assert.deepEqual((await listOutbox(SPACE_B)).map((candidate) => candidate.id), [queuedB.id]);

  const offline = await drainOutbox([queuedA], {
    send: async () => { throw new Error("offline"); },
    acknowledge: (candidate, ack) => acknowledgeOutboxItem<State>(candidate, ack),
    fail: (candidate, message) => markOutboxError<State>(candidate, message),
  });
  assert.deepEqual(offline, { confirmed: 0, failed: 1, pending: 1 });
  assert.deepEqual((await listOutbox(SPACE_A)).map((candidate) => candidate.id), [queuedA.id]);
  assert.equal((await loadLocalState<State>())?.activities[0].syncStatus, "error");

  const result = await drainOutbox([queuedA], {
    send: async (candidate) => ackFor(candidate),
    acknowledge: (candidate, ack) => acknowledgeOutboxItem<State>(candidate, ack),
    fail: (candidate, message) => markOutboxError<State>(candidate, message),
  });
  assert.deepEqual(result, { confirmed: 1, failed: 0, pending: 0 });
  assert.deepEqual(await listOutbox(SPACE_A), []);
  assert.deepEqual((await listOutbox(SPACE_B)).map((candidate) => candidate.id), [queuedB.id]);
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
  assert.throws(() => validateAck(queued, {
    ...ack,
    accepted_event: { ...ack.accepted_event, kind: "expense" },
  }), /evento aceptado/);
  assert.throws(() => validateAck(queued, {
    ...ack,
    accepted_event: { ...ack.accepted_event, payment_method: "transferencia" },
  }), /evento aceptado/);
  assert.throws(() => validateAck(queued, {
    ...ack,
    receipt: { ...ack.receipt, agent_assignment_id: uuid() },
  }), /recibo remoto/);
  assert.throws(() => validateAck(queued, {
    ...ack,
    receipt: { ...ack.receipt, kind: "expense" },
  }), /recibo remoto/);
  assert.throws(() => validateAck(queued, {
    ...ack,
    receipt: { ...ack.receipt, payment_method: "transferencia" },
  }), /recibo remoto/);
});

function controlItem(spaceId = SPACE_A, assignmentId = AGENT): AgentControlOutboxItem {
  const key = uuid();
  return {
    kind: "agent_control",
    id: key,
    spaceId,
    assignmentId,
    queuedAt: "2026-01-01T00:00:00.000Z",
    command: {
      idempotency_key: key,
      space_id: spaceId,
      agent_assignment_id: assignmentId,
      confirmed_by: PERSON,
      display_name: "Caja",
      capabilities: ["record_sales"],
      budget: { max_command_clp: 25_000, max_commands: 8 },
    },
  };
}

function controlAckFor(item: AgentControlOutboxItem): AgentControlAck {
  return {
    protocol_version: CONTROL_ACK_VERSION,
    space_id: item.spaceId,
    agent_assignment_id: item.assignmentId,
    idempotency_key: item.id,
    assignment: {
      space_id: item.spaceId,
      id: item.assignmentId,
      display_name: item.command.display_name,
      capabilities: item.command.capabilities,
      budget: item.command.budget,
      executed_commands: 0,
    },
    receipt: {
      id: uuid(), command_key: item.id, space_id: item.spaceId,
      agent_assignment_id: item.assignmentId, granted: ["record_sales"], revoked: [],
      budget: item.command.budget, message: "aplicado",
    },
  };
}

type AgentState = State & {
  agents: Array<{ id: string; spaceId: string; syncStatus: "queued" | "confirmed" | "error"; remoteReceiptId?: string }>;
  agentChanges: Array<{ id: string; spaceId: string; assignmentId: string; syncStatus: "queued" | "confirmed" | "error"; remoteReceiptId?: string }>;
  messages: Record<string, Array<{ body: string }>>;
};

test("agent control survives reload and only a fully scoped ACK removes it", async () => {
  const queued = controlItem();
  const state: AgentState = {
    activities: [],
    agents: [{ id: queued.assignmentId, spaceId: queued.spaceId, syncStatus: "queued" }],
    agentChanges: [{ id: queued.id, spaceId: queued.spaceId, assignmentId: queued.assignmentId, syncStatus: "queued" }],
    messages: { [agentScopeKey(queued.spaceId, queued.assignmentId)]: [{ body: "solo caja" }] },
  };
  await enqueueLocalChange(state, queued);
  assert.deepEqual(await loadLocalState<AgentState>(), state);
  assert.deepEqual((await listOutbox(SPACE_A)).map((candidate) => candidate.id), [queued.id]);

  const crossed = { ...controlAckFor(queued), agent_assignment_id: uuid() } as AgentControlAck;
  await assert.rejects(acknowledgeAgentControl<AgentState>(queued, crossed), /otro agente o espacio/);
  assert.equal((await listOutbox()).length, 1);

  const ack = controlAckFor(queued);
  await acknowledgeAgentControl<AgentState>(queued, ack);
  const reloaded = await loadLocalState<AgentState>();
  assert.deepEqual(await listOutbox(), []);
  assert.equal(reloaded?.agents[0].syncStatus, "confirmed");
  assert.equal(reloaded?.agentChanges[0].remoteReceiptId, ack.receipt.id);
});

test("a scoped denial receipt is persisted, removes only its command, and survives reload", async () => {
  const queued = item();
  const state: State = { activities: [{ receipt: queued.id, spaceId: queued.spaceId, syncStatus: "queued" }] };
  await enqueueLocalChange(state, queued);
  const denial: DenialReceipt = {
    id: uuid(), command_key: queued.id, space_id: queued.spaceId,
    agent_assignment_id: queued.command.proposal.agent_assignment_id,
    reason: "command_amount_exceeded", message: "Aumenta el límite o reduce el monto",
    required_capability: "record_sales", kind: "sale", amount: 4_500, payment_method: "efectivo",
    max_command_clp: 1_000, remaining_commands: 2,
  };
  assert.equal(validateDenialReceipt(queued, denial), denial);
  await acknowledgeDeniedOutboxItem<State>(queued, denial);
  assert.deepEqual(await listOutbox(), []);
  const reloaded = await loadLocalState<State>();
  assert.equal(reloaded?.activities[0].syncStatus, "denied");
  assert.equal(reloaded?.activities[0].denialReceipt?.id, denial.id);
  assert.throws(() => validateDenialReceipt(queued, { ...denial, space_id: SPACE_B }), /otro comando/);
  assert.throws(() => validateDenialReceipt(queued, { ...denial, payment_method: "transferencia" }), /otro comando/);
});

test("mixed financial and control outbox uses transactional enqueue order, not caller time or UUID", async () => {
  const financial = item();
  const control = controlItem();
  control.queuedAt = "2026-01-01T00:00:02.000Z";
  financial.queuedAt = "2026-01-01T00:00:01.000Z";
  const state: AgentState = {
    activities: [{ receipt: financial.id, spaceId: financial.spaceId, syncStatus: "queued" }],
    agents: [{ id: control.assignmentId, spaceId: control.spaceId, syncStatus: "queued" }],
    agentChanges: [{ id: control.id, spaceId: control.spaceId, assignmentId: control.assignmentId, syncStatus: "queued" }],
    messages: {},
  };
  await enqueueLocalChange(state, control);
  await enqueueLocalChange(state, financial);
  const queued = await listOutbox();
  assert.deepEqual(queued.map((candidate) => candidate.id), [control.id, financial.id]);
  assert.deepEqual(queued.map((candidate) => candidate.enqueueOrdinal), [1, 2]);
});

test("control ACK rejects cross-space policy and local memory keys isolate assignment plus space", () => {
  const queued = controlItem();
  const ack = controlAckFor(queued);
  assert.equal(validateControlAck(queued, ack), ack);
  assert.throws(() => validateControlAck(queued, {
    ...ack,
    assignment: { ...ack.assignment, space_id: SPACE_B },
  }), /política aplicada/);
  assert.notEqual(agentScopeKey(SPACE_A, AGENT), agentScopeKey(SPACE_B, AGENT));
  const otherAgent = uuid();
  assert.notEqual(agentScopeKey(SPACE_A, AGENT), agentScopeKey(SPACE_A, otherAgent));
  const activity = [
    { spaceId: SPACE_A, assignmentId: AGENT, value: "a" },
    { spaceId: SPACE_A, assignmentId: otherAgent, value: "b" },
    { spaceId: SPACE_B, assignmentId: AGENT, value: "c" },
  ];
  assert.deepEqual(valuesForAgent(activity, SPACE_A, AGENT), [activity[0]]);
});


test("two stale tabs enqueue behind a barrier without losing either visible activity or command", async () => {
  const first = item();
  const second = item();
  const firstState: State = { activities: [{ receipt: first.id, spaceId: first.spaceId, syncStatus: "queued" }] };
  const secondState: State = { activities: [{ receipt: second.id, spaceId: second.spaceId, syncStatus: "queued" }] };
  let arrivals = 0;
  let open!: () => void;
  const barrier = new Promise<void>((resolve) => { open = resolve; });
  const enter = async () => {
    arrivals += 1;
    if (arrivals === 2) open();
    await barrier;
  };

  await Promise.all([
    (async () => { await enter(); await enqueueLocalChange(firstState, first); })(),
    (async () => { await enter(); await enqueueLocalChange(secondState, second); })(),
  ]);

  const stored = await loadLocalState<State>();
  assert.deepEqual(new Set(stored?.activities.map((activity) => activity.receipt)), new Set([first.id, second.id]));
  const queued = await listOutbox();
  assert.deepEqual(new Set(queued.map((candidate) => candidate.id)), new Set([first.id, second.id]));
  assert.deepEqual(queued.map((candidate) => candidate.enqueueOrdinal).sort(), [1, 2]);
});

test("fallback serializes concurrent stale enqueues with the same visible and FIFO facts", async () => {
  Object.assign(globalThis, { window: {}, localStorage: new MemoryStorage() });
  const first = item();
  const second = item();
  await Promise.all([
    enqueueLocalChange<State>({ activities: [{ receipt: first.id, spaceId: first.spaceId, syncStatus: "queued" }] }, first),
    enqueueLocalChange<State>({ activities: [{ receipt: second.id, spaceId: second.spaceId, syncStatus: "queued" }] }, second),
  ]);
  assert.deepEqual(new Set((await loadLocalState<State>())?.activities.map((activity) => activity.receipt)), new Set([first.id, second.id]));
  assert.deepEqual((await listOutbox()).map((candidate) => candidate.enqueueOrdinal), [1, 2]);
});

test("v1 reload normalizes old commands before assigning a post-upgrade ordinal", async () => {
  const legacy = item();
  const legacyState: State = { activities: [{ receipt: legacy.id, spaceId: legacy.spaceId, syncStatus: "queued" }] };
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open("rutbusiness-local-v1", 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      database.createObjectStore("state", { keyPath: "key" }).put({ key: "current", value: legacyState, updatedAt: legacy.queuedAt });
      database.createObjectStore("outbox", { keyPath: "id" }).put(legacy);
    };
    request.onsuccess = () => { request.result.close(); resolve(); };
    request.onerror = () => reject(request.error);
  });
  const afterReload = item();
  await enqueueLocalChange<State>({ activities: [{ receipt: afterReload.id, spaceId: afterReload.spaceId, syncStatus: "queued" }] }, afterReload);
  const queued = await listOutbox();
  assert.deepEqual(queued.map((candidate) => candidate.id), [legacy.id, afterReload.id]);
  assert.deepEqual(queued.map((candidate) => candidate.enqueueOrdinal), [1, 2]);
});

test("two tabs ACKing one listing converge and a late duplicate error cannot demote confirmation", async () => {
  const queued = item();
  await enqueueLocalChange<State>({ activities: [{ receipt: queued.id, spaceId: queued.spaceId, syncStatus: "queued" }] }, queued);
  const [tabA] = await listOutbox();
  const [tabB] = await listOutbox();
  assert.notEqual(tabA, tabB);
  const ack = ackFor(queued);

  const results = await Promise.all([
    acknowledgeOutboxItem<State>(tabA as FinancialOutboxItem, ack),
    acknowledgeOutboxItem<State>(tabB as FinancialOutboxItem, ack),
  ]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal(await markOutboxError<State>(tabB as FinancialOutboxItem, "respuesta tardía"), false);
  assert.deepEqual(await listOutbox(), []);
  const stored = await loadLocalState<State>();
  assert.equal(stored?.activities[0].syncStatus, "confirmed");
  assert.equal(stored?.activities[0].syncError, undefined);
});

function forceKey(queued: FinancialOutboxItem, key: string): FinancialOutboxItem {
  return {
    ...queued,
    id: key,
    command: { ...queued.command, idempotency_key: key },
  };
}

async function assertReversedUuidOrderForCurrentBackend(): Promise<void> {
  const lexicallyLast = forceKey(item(), "ffffffff-ffff-7fff-8fff-ffffffffffff");
  const lexicallyFirst = forceKey(item(), "00000000-0000-7000-8000-000000000001");
  lexicallyLast.queuedAt = "2026-01-01T00:00:00.000Z";
  lexicallyFirst.queuedAt = lexicallyLast.queuedAt;
  await enqueueLocalChange<State>({ activities: [{ receipt: lexicallyLast.id, spaceId: SPACE_A, syncStatus: "queued" }] }, lexicallyLast);
  await enqueueLocalChange<State>({ activities: [{ receipt: lexicallyFirst.id, spaceId: SPACE_A, syncStatus: "queued" }] }, lexicallyFirst);
  const queued = await listOutbox();
  assert.deepEqual(queued.map((candidate) => candidate.id), [lexicallyLast.id, lexicallyFirst.id]);
  assert.deepEqual(queued.map((candidate) => candidate.enqueueOrdinal), [1, 2]);
}

test("reversed UUIDs use the same durable FIFO ordinal in IndexedDB and fallback", async () => {
  await assertReversedUuidOrderForCurrentBackend();
  Object.assign(globalThis, { window: {}, localStorage: new MemoryStorage() });
  await assertReversedUuidOrderForCurrentBackend();
});

test("enqueue during an active drain sets a durable rerun and is not stranded", async () => {
  const first = item();
  const second = item();
  await enqueueLocalChange<State>({ activities: [{ receipt: first.id, spaceId: first.spaceId, syncStatus: "queued" }] }, first);
  let pass = 0;
  let started!: () => void;
  let release!: () => void;
  const firstPassStarted = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const snapshots: string[][] = [];
  const scheduler = new SyncDrainScheduler({
    profileId: PERSON,
    ownerId: "tab-owner",
    runPass: async () => {
      pass += 1;
      const snapshot = await listOutbox();
      snapshots.push(snapshot.map((candidate) => candidate.id));
      if (pass === 1) {
        started();
        await gate;
      }
      for (const candidate of snapshot) {
        if (candidate.kind !== "agent_control") await acknowledgeOutboxItem<State>(candidate, ackFor(candidate));
      }
    },
  });

  const draining = scheduler.request();
  await firstPassStarted;
  await enqueueLocalChange<State>({ activities: [{ receipt: second.id, spaceId: second.spaceId, syncStatus: "queued" }] }, second);
  const requestedDuringDrain = scheduler.request();
  release();
  await Promise.all([draining, requestedDuringDrain]);

  assert.equal(pass, 2);
  assert.deepEqual(snapshots, [[first.id], [second.id]]);
  assert.deepEqual(await listOutbox(), []);
  assert.deepEqual(new Set((await loadLocalState<State>())?.activities.map((activity) => activity.syncStatus)), new Set(["confirmed"]));
});

test("seeded virtual backoff retries finitely and coalesces concurrent tab requests", async (context) => {
  const seed = 6_001;
  const delays: number[] = [];
  let passes = 0;
  const scheduler = new SyncDrainScheduler({
    profileId: PERSON,
    ownerId: `seed-${seed}`,
    maxPasses: 3,
    retryDelayMs: (failedPasses) => failedPasses * 10,
    sleep: async (delayMs) => { delays.push(delayMs); },
    runPass: async () => {
      passes += 1;
      if (passes < 3) {
        void scheduler.request();
        throw new Error(`connection-failure-${passes}`);
      }
    },
  });
  await scheduler.request();
  assert.equal(passes, 3);
  assert.deepEqual(delays, [10, 20]);
  context.diagnostic(`conformance seed=${seed} trace=connection-failure>backoff>recovered`);
});

test("seeded scheduler reruns stop at the finite pass envelope", async (context) => {
  const seed = 6_002;
  const delays: number[] = [];
  let passes = 0;
  const scheduler = new SyncDrainScheduler({
    profileId: PERSON,
    ownerId: `seed-${seed}`,
    maxPasses: 3,
    retryDelayMs: (failedPasses) => failedPasses,
    sleep: async (delayMs) => { delays.push(delayMs); },
    runPass: async () => {
      passes += 1;
      void scheduler.request();
      throw new Error(`connection-failure-${passes}`);
    },
  });
  await assert.rejects(scheduler.request(), /connection-failure-3/);
  assert.equal(passes, 3);
  assert.deepEqual(delays, [1, 2]);
  context.diagnostic(`conformance seed=${seed} trace=connection-failure>bounded-at-3`);
});

test("a crashed owner is fenced and a reloaded tab takes over after the lease", async () => {
  const first = await requestDrainLease(PERSON, "tab-before-reload", 100, 1_000);
  assert.ok(first);
  assert.equal(await requestDrainLease(PERSON, "tab-after-reload", 100, 1_050), null);
  const takeover = await requestDrainLease(PERSON, "tab-after-reload", 100, 1_101);
  assert.ok(takeover);
  assert.ok(takeover.fence > first.fence);
  assert.equal(await renewDrainLease(first, 100, 1_102), false);
  assert.equal(await finishDrainPass(first, 100, 1_102), "lost");
  assert.equal(await finishDrainPass(takeover, 100, 1_102), "released");
});

test("hung reconciliation times out and releases the scheduler for takeover", async () => {
  const neverFetch = (() => new Promise<Response>(() => undefined)) as typeof fetch;
  await assert.rejects(
    fetchJsonWithTimeout("https://sync.invalid/reconciliation", { method: "POST" }, 5, neverFetch),
    /Tiempo de espera/,
  );

  const first = new SyncDrainScheduler({
    profileId: PERSON,
    ownerId: "hung-tab",
    runPass: async () => {
      await fetchJsonWithTimeout("https://sync.invalid/reconciliation", { method: "POST" }, 5, neverFetch);
    },
  });
  await assert.rejects(first.request(), /Tiempo de espera/);
  let tookOver = false;
  const second = new SyncDrainScheduler({
    profileId: PERSON,
    ownerId: "replacement-tab",
    runPass: async () => { tookOver = true; },
  });
  await second.request();
  assert.equal(tookOver, true);
});

test("mixed drain results stop FIFO and report both confirmed and still-pending facts", async () => {
  const first = { ...item(), enqueueOrdinal: 1 };
  const second = { ...item(), enqueueOrdinal: 2 };
  const third = { ...item(), enqueueOrdinal: 3 };
  const sent: string[] = [];
  const result = await drainOutbox([third, second, first], {
    send: async (candidate) => {
      sent.push(candidate.id);
      if (candidate.id === second.id) throw new Error("sin red");
      return ackFor(candidate);
    },
    acknowledge: async () => undefined,
    fail: async () => undefined,
  });
  assert.deepEqual(sent, [first.id, second.id]);
  assert.deepEqual(result, { confirmed: 1, failed: 1, pending: 2 });
  const notice = describeSyncOutcome({
    confirmedFinancial: 1,
    confirmedControls: 0,
    deniedFinancial: 0,
    pending: result.pending,
    failed: result.failed,
    reconciliationDiverged: false,
    reconciliationFailed: true,
  });
  assert.match(notice, /1 cambio confirmado por el servidor/);
  assert.match(notice, /2 cambios siguen en la cola local/);
  assert.match(notice, /conciliación no pudo completarse/);
});

test("reconciliation rejects malformed sequences, duplicates, and inconsistent reports without merging", () => {
  const accepted = [{
    idempotency_key: uuid(),
    event_id: uuid(),
    sequence: 1,
    agent_assignment_id: AGENT,
    kind: contractFixture.economic_case.kind,
    amount: contractFixture.economic_case.amount,
    payment_method: contractFixture.economic_case.payment_method,
  }];
  const inSync = {
    protocol_version: RECONCILE_VERSION,
    space_id: SPACE_A,
    status: "in_sync",
    remote_sequence: 1,
    missing_on_client: [],
    unknown_to_server: [],
  };
  assert.equal(validateReconciliation(SPACE_A, accepted, inSync), inSync);
  assert.throws(() => validateReconciliation(SPACE_A, [{ ...accepted[0], kind: "credit" }], inSync), /económica inválida/);
  assert.throws(() => validateReconciliation(SPACE_A, [...accepted, { ...accepted[0], sequence: 2 }], inSync), /duplicados/);
  assert.throws(() => validateReconciliation(SPACE_A, [{ ...accepted[0], sequence: 2 }, accepted[0]], inSync), /secuencia/);
  assert.throws(() => validateReconciliation(SPACE_A, accepted, { ...inSync, status: "diverged" }), /no explicó/);
  assert.throws(() => validateReconciliation(SPACE_A, accepted, {
    ...inSync,
    status: "diverged",
    unknown_to_server: [{ ...accepted[0], idempotency_key: uuid(), event_id: uuid() }],
  }), /cliente no envió/);
  assert.throws(() => validateReconciliation(SPACE_A, accepted, {
    ...inSync,
    status: "diverged",
    missing_on_client: [{ ...accepted[0], idempotency_key: uuid(), event_id: uuid() }],
  }), /omitió/);
  const economicDivergence = {
    ...inSync,
    status: "diverged",
    missing_on_client: [{ ...accepted[0], payment_method: contractFixture.economic_case.mismatched_payment_method }],
    unknown_to_server: accepted,
  };
  assert.equal(validateReconciliation(SPACE_A, accepted, economicDivergence), economicDivergence);
  const divergence = {
    ...inSync,
    status: "diverged",
    remote_sequence: 2,
    missing_on_client: [{ ...accepted[0], idempotency_key: uuid(), event_id: uuid(), sequence: 2 }],
  };
  assert.equal(validateReconciliation(SPACE_A, accepted, divergence), divergence);
});
