import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import { createLocalBackup } from "../app/local-backup.ts";
import type { BrowserPersistedState } from "../app/local-backup.ts";
import {
  enqueueLocalChange,
  installSyntheticDemo,
  listOutbox,
  loadLocalState,
  markSyntheticDemoBackupExported,
  resetSyntheticDemo,
} from "../app/local-store.ts";
import {
  createSyntheticDemoSeed,
  SYNTHETIC_DEMO_AGENT_ID,
  SYNTHETIC_DEMO_GUIDED_SALE,
  SYNTHETIC_DEMO_LABEL,
  SYNTHETIC_DEMO_PROFILE,
  SYNTHETIC_DEMO_SPACE,
} from "../app/synthetic-demo.ts";
import type { SyntheticDemoSession } from "../app/synthetic-demo.ts";
import type { FinancialOutboxItem } from "../app/sync-contract.ts";

const DATABASE = "rutbusiness-local-v1";
const REAL_SPACE = "0195f000-0000-7000-8000-000000000001";
const REAL_AGENT = "0195f000-0000-7000-8000-000000000101";
const REAL_PROFILE = "0195f000-0000-7000-8000-000000000201";
const REAL_ACTIVITY = "0195f000-0000-7000-8000-000000000301";
const REAL_RECEIPT = "0195f000-0000-7000-8000-000000000401";

type TestState = BrowserPersistedState & { syntheticDemo?: SyntheticDemoSession };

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

function realFacts(): { state: TestState; outbox: FinancialOutboxItem } {
  const state: TestState = {
    activities: [{
      id: REAL_ACTIVITY, spaceId: REAL_SPACE, agentAssignmentId: REAL_AGENT, kind: "sale",
      description: "Registro local previo", amount: "4500", amountClp: 4_500, person: "",
      paymentMethod: "efectivo", createdAt: "2025-01-01T12:00:00.000Z", receipt: REAL_RECEIPT, syncStatus: "queued",
    }],
    agents: [{
      id: REAL_AGENT, name: "Asignación local", role: "Ventas", spaceId: REAL_SPACE,
      capabilities: ["record_sales"], maxCommandClp: 500_000, maxCommands: 100, syncStatus: "confirmed",
    }],
    agentChanges: [],
    messages: { [`${REAL_SPACE}:${REAL_AGENT}`]: [{ id: "real-local-message", from: "agent", body: "Dato local previo" }] },
  };
  return {
    state,
    outbox: {
      kind: "financial", id: REAL_RECEIPT, spaceId: REAL_SPACE, assignmentId: REAL_AGENT,
      queuedAt: "2025-01-01T12:00:00.000Z",
      command: {
        idempotency_key: REAL_RECEIPT, confirmed_by: REAL_PROFILE,
        proposal: {
          id: REAL_ACTIVITY, space_id: REAL_SPACE, agent_assignment_id: REAL_AGENT, kind: "sale",
          description: "Registro local previo", amount: 4_500, person: null, payment_method: "efectivo", risk: "amber",
        },
      },
    },
  };
}

function guidedFacts(state: TestState, generation: number, suffix = "2"): { state: TestState; outbox: FinancialOutboxItem } {
  const receipt = suffix === "2" ? SYNTHETIC_DEMO_GUIDED_SALE.receipt : `0295f000-0000-7000-8000-00000000d40${suffix}`;
  const activityId = suffix === "2" ? SYNTHETIC_DEMO_GUIDED_SALE.activityId : `0295f000-0000-7000-8000-00000000d30${suffix}`;
  const activity = {
    id: activityId,
    spaceId: SYNTHETIC_DEMO_SPACE.id,
    agentAssignmentId: SYNTHETIC_DEMO_AGENT_ID,
    kind: "sale" as const,
    description: SYNTHETIC_DEMO_GUIDED_SALE.description,
    amount: String(SYNTHETIC_DEMO_GUIDED_SALE.amountClp),
    amountClp: SYNTHETIC_DEMO_GUIDED_SALE.amountClp,
    person: "",
    paymentMethod: SYNTHETIC_DEMO_GUIDED_SALE.paymentMethod,
    createdAt: SYNTHETIC_DEMO_GUIDED_SALE.createdAt,
    receipt,
    syncStatus: "queued" as const,
  };
  return {
    state: { ...state, activities: [...state.activities, activity] },
    outbox: {
      kind: "financial", id: receipt, spaceId: SYNTHETIC_DEMO_SPACE.id,
      assignmentId: SYNTHETIC_DEMO_AGENT_ID, queuedAt: activity.createdAt, demoGeneration: generation,
      command: {
        idempotency_key: receipt, confirmed_by: SYNTHETIC_DEMO_PROFILE.id,
        proposal: {
          id: activityId, space_id: SYNTHETIC_DEMO_SPACE.id, agent_assignment_id: SYNTHETIC_DEMO_AGENT_ID,
          kind: "sale", description: activity.description, amount: activity.amountClp, person: null,
          payment_method: activity.paymentMethod, risk: "amber",
        },
      },
    },
  };
}

beforeEach(deleteDatabase);
afterEach(deleteDatabase);

test("the opt-in seed is deterministic, obviously fictional, and bounded to one reserved scope", () => {
  const first = createSyntheticDemoSeed(7);
  const second = createSyntheticDemoSeed(7);
  assert.deepEqual(first, second);
  assert.match(SYNTHETIC_DEMO_SPACE.name, new RegExp(SYNTHETIC_DEMO_LABEL));
  assert.match(first.agent.name, /ficticio/u);
  assert.deepEqual(first.agent.capabilities, ["record_sales"]);
  assert.deepEqual({ max: first.agent.maxCommandClp, commands: first.agent.maxCommands }, { max: 20_000, commands: 4 });
  assert.deepEqual({ amount: first.activity.amountClp, payment: first.activity.paymentMethod, date: first.activity.createdAt }, {
    amount: 6_750, payment: "efectivo", date: "2025-01-15T14:30:00.000Z",
  });
  const allText = JSON.stringify(first);
  assert.doesNotMatch(allText, /\b\d{1,2}\.\d{3}\.\d{3}-[\dkK]\b/u, "the seed contains no RUT-looking identifier");
  assert.doesNotMatch(allText, /@|https?:|\+56|calle|avenida/iu, "the seed contains no contact or address");
});

test("install/resume, strict reviewed bindings, backup label, and exact reset preserve real local facts", async () => {
  const real = realFacts();
  await enqueueLocalChange(real.state, real.outbox);
  const realBefore = structuredClone(real.state);

  const installed = await installSyntheticDemo<TestState>();
  assert.ok(installed.syntheticDemo);
  const generation = installed.syntheticDemo.generation;
  const resumed = await installSyntheticDemo<TestState>();
  assert.equal(resumed.syntheticDemo?.generation, generation, "restart/resume must not reseed or duplicate");
  assert.equal(resumed.activities.filter((entry) => entry.spaceId === SYNTHETIC_DEMO_SPACE.id).length, 1);
  assert.deepEqual(resumed.activities.filter((entry) => entry.spaceId === REAL_SPACE), realBefore.activities);
  assert.deepEqual(resumed.agents.filter((entry) => entry.spaceId === REAL_SPACE), realBefore.agents);

  const guided = guidedFacts(resumed, generation);
  const committed = await enqueueLocalChange(guided.state, guided.outbox);
  const visible = committed.activities.find((entry) => entry.receipt === SYNTHETIC_DEMO_GUIDED_SALE.receipt);
  const command = (await listOutbox(SYNTHETIC_DEMO_SPACE.id)).find((entry) => entry.id === SYNTHETIC_DEMO_GUIDED_SALE.receipt);
  assert.ok(visible && command?.kind !== "agent_control");
  assert.deepEqual({ amount: visible.amountClp, payment: visible.paymentMethod, description: visible.description }, {
    amount: command.command.proposal.amount,
    payment: command.command.proposal.payment_method,
    description: command.command.proposal.description,
  }, "the append-only command must bind the exact human-reviewed CLP, payment, and description");
  assert.equal(command.command.confirmed_by, SYNTHETIC_DEMO_PROFILE.id);

  const marked = await markSyntheticDemoBackupExported<TestState>(generation);
  assert.equal(marked.syntheticDemo?.backupExported, true);
  const backup = await createLocalBackup(SYNTHETIC_DEMO_PROFILE.id, SYNTHETIC_DEMO_SPACE, marked, "2025-01-17T12:00:00.000Z");
  assert.equal(backup.bundle.space.name.includes(SYNTHETIC_DEMO_LABEL), true);
  assert.equal(backup.bundle.profile_id, SYNTHETIC_DEMO_PROFILE.id);
  assert.equal(backup.bundle.counts.activities, 2);
  assert.equal(backup.bundle.sections.activities[1].amount_clp, "12400");
  assert.equal(backup.bundle.sections.activities[1].payment_method, "transferencia");

  assert.equal(await resetSyntheticDemo<TestState>(generation), "reset");
  const after = await loadLocalState<TestState>();
  assert.ok(after);
  assert.deepEqual(after.activities, realBefore.activities);
  assert.deepEqual(after.agents, realBefore.agents);
  assert.deepEqual(after.messages, realBefore.messages);
  assert.equal(after.syntheticDemo, undefined);
  assert.deepEqual((await listOutbox()).map((entry) => entry.spaceId), [REAL_SPACE]);
});

test("reset wins a multitab append race and an old generation cannot delete or resurrect a newer demo", async () => {
  const installed = await installSyntheticDemo<TestState>();
  const generation = installed.syntheticDemo!.generation;
  const staleAppend = guidedFacts(installed, generation, "3");
  const outcomes = await Promise.allSettled([
    resetSyntheticDemo<TestState>(generation),
    enqueueLocalChange(staleAppend.state, staleAppend.outbox),
  ]);
  assert.equal(outcomes[0].status, "fulfilled");
  const afterRace = await loadLocalState<TestState>();
  assert.equal(afterRace?.activities.some((entry) => entry.spaceId === SYNTHETIC_DEMO_SPACE.id) ?? false, false);
  assert.equal((await listOutbox()).some((entry) => entry.spaceId === SYNTHETIC_DEMO_SPACE.id), false);

  // A tab that exited demo but still holds a stale mixed snapshot may enqueue a
  // normal movement; the tombstone must fence demo facts from that merge too.
  const real = realFacts();
  const staleMixed: TestState = {
    ...installed,
    activities: [...installed.activities, ...real.state.activities],
    agents: [...installed.agents, ...real.state.agents],
    messages: { ...installed.messages, ...real.state.messages },
  };
  await enqueueLocalChange(staleMixed, real.outbox);
  const afterOrdinaryStaleWrite = await loadLocalState<TestState>();
  assert.equal(afterOrdinaryStaleWrite?.activities.some((entry) => entry.spaceId === SYNTHETIC_DEMO_SPACE.id), false);
  assert.equal(afterOrdinaryStaleWrite?.activities.some((entry) => entry.spaceId === REAL_SPACE), true);

  const newer = await installSyntheticDemo<TestState>();
  assert.ok(newer.syntheticDemo!.generation > generation);
  assert.equal(await resetSyntheticDemo<TestState>(generation), "newer-session");
  await assert.rejects(enqueueLocalChange(staleAppend.state, staleAppend.outbox), /ya fue restablecida/u);
  const final = await loadLocalState<TestState>();
  assert.equal(final?.syntheticDemo?.generation, newer.syntheticDemo!.generation);
  assert.equal(final?.activities.filter((entry) => entry.spaceId === SYNTHETIC_DEMO_SPACE.id).length, 1);
});
