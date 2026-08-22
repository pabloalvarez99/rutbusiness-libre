import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { beforeEach } from "node:test";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import {
  acknowledgeAgentControl,
  acknowledgeDeniedOutboxItem,
  acknowledgeOutboxItem,
  enqueueLocalChange,
  listOutbox,
  loadLocalState,
  markOutboxError,
} from "../app/local-store.ts";
import { agentScopeKey, valuesForAgent } from "../app/agent-scope.ts";
import { ACK_VERSION, CONTROL_ACK_VERSION, drainOutbox, validateAck, validateControlAck, validateDenialReceipt } from "../app/sync-contract.ts";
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
  assert.deepEqual(reloadedOutbox, [queued]);
  assert.notEqual(reloadedOutbox[0].kind, "agent_control");
  if (reloadedOutbox[0].kind !== "agent_control") {
    assert.equal(reloadedOutbox[0].command.proposal.amount, 4_500);
    assert.equal(reloadedOutbox[0].command.proposal.payment_method, "efectivo");
  }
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
  assert.deepEqual(await listOutbox(SPACE_A), [queued]);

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

test("mixed financial and control outbox uses durable queue time, not random UUID order", async () => {
  const financial = item();
  const control = controlItem();
  control.queuedAt = "2026-01-01T00:00:01.000Z";
  financial.queuedAt = "2026-01-01T00:00:02.000Z";
  const state: AgentState = {
    activities: [{ receipt: financial.id, spaceId: financial.spaceId, syncStatus: "queued" }],
    agents: [{ id: control.assignmentId, spaceId: control.spaceId, syncStatus: "queued" }],
    agentChanges: [{ id: control.id, spaceId: control.spaceId, assignmentId: control.assignmentId, syncStatus: "queued" }],
    messages: {},
  };
  await enqueueLocalChange(state, financial);
  await enqueueLocalChange(state, control);
  assert.deepEqual(await listOutbox(), [control, financial]);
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
