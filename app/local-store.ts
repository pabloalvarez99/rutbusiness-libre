import { validateAck, validateControlAck, validateDenialReceipt } from "./sync-contract.ts";
import {
  ensureFallbackStorageReady,
  ensureLocalStorageReady,
  LOCAL_FALLBACK_KEY,
  LOCAL_FALLBACK_LOCK,
  LOCAL_META_STORE,
  LOCAL_OUTBOX_STORE,
  LOCAL_STATE_STORE,
} from "./local-migrations.ts";
import { beginLocalOperation } from "./local-operation.ts";
import {
  createSyntheticDemoSeed,
  isSyntheticDemoSession,
  isSyntheticDemoSpace,
  SYNTHETIC_DEMO_LIFECYCLE_KEY,
  SYNTHETIC_DEMO_SPACE,
  withoutSyntheticDemoScope,
} from "./synthetic-demo.ts";
import type { SyntheticDemoHostState, SyntheticDemoSession } from "./synthetic-demo.ts";
import type {
  AgentControlAck,
  AgentControlOutboxItem,
  DenialReceipt,
  FinancialOutboxItem,
  OutboxItem,
  SyncAck,
} from "./sync-contract.ts";

const STATE_STORE = LOCAL_STATE_STORE;
const OUTBOX_STORE = LOCAL_OUTBOX_STORE;
const META_STORE = LOCAL_META_STORE;
const FALLBACK_KEY = LOCAL_FALLBACK_KEY;
const ORDINAL_KEY = "enqueue-ordinal";
const DRAIN_PREFIX = "drain:";
const FALLBACK_LOCK = LOCAL_FALLBACK_LOCK;
export const LOCAL_CHANGE_CHANNEL = "rutbusiness.local-change.v1";

type SyncState = "queued" | "confirmed" | "error" | "denied";
export type DurableActivity = {
  receipt: string;
  spaceId: string;
  syncStatus: SyncState;
  syncError?: string;
  remoteEventId?: string;
  remoteReceiptId?: string;
  remoteSequence?: number;
  remoteEvent?: SyncAck["accepted_event"];
  remoteReceipt?: SyncAck["receipt"];
  denialReceipt?: DenialReceipt;
};
export type DurableState = { activities: DurableActivity[] };
export type DurableAgentState = DurableState & {
  agents: Array<{
    id: string;
    spaceId: string;
    syncStatus: SyncState;
    syncError?: string;
    remoteReceiptId?: string;
    pendingChangeId?: string;
  }>;
  agentChanges: Array<{
    id: string;
    spaceId: string;
    assignmentId: string;
    syncStatus: SyncState;
    syncError?: string;
    remoteReceiptId?: string;
  }>;
};
type StoredState<T> = { key: "current"; value: T; updatedAt: string };
type CounterRecord = { key: typeof ORDINAL_KEY; value: number };
type DrainCoordinator = {
  key: string;
  profileId: string;
  ownerId: string | null;
  fence: number;
  expiresAt: number;
  pending: boolean;
};
export type DrainLease = { profileId: string; ownerId: string; fence: number };
export type DrainCompletion = "released" | "rerun" | "lost";
type FallbackEnvelope<T> = {
  state: T | null;
  outbox: OutboxItem[];
  nextEnqueueOrdinal: number;
  coordinators: Record<string, DrainCoordinator>;
};
type SyntheticDemoDurableState = DurableAgentState & SyntheticDemoHostState;
type SyntheticDemoLifecycle = {
  key: typeof SYNTHETIC_DEMO_LIFECYCLE_KEY;
  generation: number;
  active: boolean;
  priorStateWasNull: boolean;
};
const SYNTHETIC_DEMO_FALLBACK_LIFECYCLE_KEY = "rutbusiness.synthetic-demo.lifecycle.v1";

export type SyntheticDemoResetResult = "reset" | "already-reset" | "newer-session";

/** Allowlisted durable facts used by the browser backup transport. */
export type LocalRecoverySnapshot<T> = {
  state: T;
  outbox: OutboxItem[];
  nextEnqueueOrdinal: number;
};

/** Test-only interruption seam; production callers never install it. */
export type LocalRestoreOptions = { conformanceFault?: "before_commit" };

function hasIndexedDb(): boolean {
  return typeof window !== "undefined" && "indexedDB" in window;
}

function openDatabase(): Promise<IDBDatabase> {
  return ensureLocalStorageReady();
}

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Falló una lectura local"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  const finishOperation = beginLocalOperation("transaction");
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = <T>(callback: (value?: T) => void, value?: T) => {
      if (finished) return;
      finished = true;
      finishOperation();
      callback(value);
    };
    transaction.oncomplete = () => finish(resolve);
    transaction.onerror = () => finish(reject, transaction.error ?? new Error("Falló una escritura local"));
    transaction.onabort = () => finish(reject, transaction.error ?? new Error("Se canceló una escritura local"));
  });
}

function readFallback<T>(): FallbackEnvelope<T> {
  const raw = localStorage.getItem(FALLBACK_KEY);
  if (!raw) return { state: null, outbox: [], nextEnqueueOrdinal: 0, coordinators: {} };
  const parsed = JSON.parse(raw) as Partial<FallbackEnvelope<T>>;
  const outbox = Array.isArray(parsed.outbox) ? parsed.outbox : [];
  const maximumOrdinal = outbox.reduce(
    (maximum, item) => Math.max(maximum, Number.isSafeInteger(item.enqueueOrdinal) ? Number(item.enqueueOrdinal) : 0),
    0,
  );
  return {
    state: parsed.state ?? null,
    outbox,
    nextEnqueueOrdinal: Math.max(parsed.nextEnqueueOrdinal ?? 0, maximumOrdinal),
    coordinators: parsed.coordinators ?? {},
  };
}

function writeFallback<T>(envelope: FallbackEnvelope<T>): void {
  localStorage.setItem(FALLBACK_KEY, JSON.stringify(envelope));
}

function readFallbackDemoLifecycle(): SyntheticDemoLifecycle | null {
  const raw = localStorage.getItem(SYNTHETIC_DEMO_FALLBACK_LIFECYCLE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SyntheticDemoLifecycle>;
    if (parsed.key !== SYNTHETIC_DEMO_LIFECYCLE_KEY || !Number.isSafeInteger(parsed.generation)
      || Number(parsed.generation) < 0 || typeof parsed.active !== "boolean" || typeof parsed.priorStateWasNull !== "boolean") return null;
    return parsed as SyntheticDemoLifecycle;
  } catch {
    return null;
  }
}

function writeFallbackDemoLifecycle(lifecycle: SyntheticDemoLifecycle): void {
  localStorage.setItem(SYNTHETIC_DEMO_FALLBACK_LIFECYCLE_KEY, JSON.stringify(lifecycle));
}

function emptySyntheticDemoHostState(): SyntheticDemoDurableState {
  return { activities: [], agents: [], agentChanges: [], messages: {} };
}

function addSyntheticDemoSeed<T extends SyntheticDemoDurableState>(state: T, generation: number): { state: T; outbox: OutboxItem } {
  const clean = withoutSyntheticDemoScope(state);
  const seed = createSyntheticDemoSeed(generation);
  return {
    state: {
      ...clean,
      activities: [...clean.activities, seed.activity],
      agents: [...clean.agents, seed.agent],
      messages: { ...clean.messages, [`${SYNTHETIC_DEMO_SPACE.id}:${seed.agent.id}`]: seed.messages },
      syntheticDemo: seed.session,
    } as T,
    outbox: seed.outbox,
  };
}

function isEmptyAfterSyntheticDemo<T extends SyntheticDemoDurableState>(state: T): boolean {
  const known = new Set(["activities", "agents", "agentChanges", "messages"]);
  return state.activities.length === 0 && state.agents.length === 0 && state.agentChanges.length === 0
    && Object.keys(state.messages).length === 0 && Object.keys(state).every((key) => known.has(key));
}

function fenceSyntheticDemoFromIncoming<T extends DurableState>(incoming: T, lifecycle: SyntheticDemoLifecycle | null | undefined): T {
  const candidate = incoming as unknown as Partial<SyntheticDemoDurableState>;
  if (!isSyntheticDemoSession(candidate.syntheticDemo)) return incoming;
  if (lifecycle?.active && lifecycle.generation === candidate.syntheticDemo.generation) return incoming;
  return withoutSyntheticDemoScope(candidate as SyntheticDemoDurableState) as unknown as T;
}

function assertActiveSyntheticDemo(state: SyntheticDemoDurableState | null, item: OutboxItem, lifecycle?: SyntheticDemoLifecycle | null): SyntheticDemoSession {
  const generation = item.demoGeneration;
  if (!state || !isSyntheticDemoSession(state.syntheticDemo) || !Number.isSafeInteger(generation)
    || state.syntheticDemo.generation !== generation
    || !lifecycle || !lifecycle.active || lifecycle.generation !== generation) {
    throw new Error("Esta sesión ficticia ya fue restablecida en otra pestaña; no se guardó el registro.");
  }
  return state.syntheticDemo;
}

let fallbackTail: Promise<void> = Promise.resolve();

async function withFallbackLock<T>(operation: () => Promise<T> | T): Promise<T> {
  const lockManager = typeof navigator !== "undefined"
    ? (navigator as Navigator & { locks?: { request<R>(name: string, callback: () => Promise<R> | R): Promise<R> } }).locks
    : undefined;
  const guarded = () => {
    ensureFallbackStorageReady();
    return operation();
  };
  if (lockManager) return lockManager.request(FALLBACK_LOCK, guarded);

  const previous = fallbackTail;
  let release!: () => void;
  fallbackTail = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    return await guarded();
  } finally {
    release();
  }
}

function recordKey(value: unknown, index: number): string {
  if (typeof value === "object" && value !== null) {
    const candidate = value as Record<string, unknown>;
    if (typeof candidate.receipt === "string") return `${String(candidate.spaceId)}:${candidate.receipt}`;
    if (typeof candidate.id === "string" && typeof candidate.spaceId === "string") return `${candidate.spaceId}:${candidate.id}`;
    if (typeof candidate.id === "string") return candidate.id;
  }
  // JSON is only a compatibility fallback for old unkeyed values. Do not
  // serialize every normal ledger record merely to prepare an unused argument.
  return JSON.stringify(value) || String(index);
}

function unionRecords<T>(current: T[], incoming: T[]): T[] {
  const merged = current.slice();
  const keys = new Set(current.map((value, index) => recordKey(value, index)));
  for (const [index, value] of incoming.entries()) {
    const key = recordKey(value, index);
    if (!keys.has(key)) {
      keys.add(key);
      merged.push(value);
    }
  }
  return merged;
}

function mergeMessages(current: unknown, incoming: unknown): unknown {
  if (!current || typeof current !== "object" || !incoming || typeof incoming !== "object") return incoming ?? current;
  const merged: Record<string, unknown> = { ...(incoming as Record<string, unknown>), ...(current as Record<string, unknown>) };
  for (const [scope, values] of Object.entries(incoming as Record<string, unknown>)) {
    const currentValues = (current as Record<string, unknown>)[scope];
    if (Array.isArray(values) && Array.isArray(currentValues)) merged[scope] = unionRecords(currentValues, values);
  }
  return merged;
}

function mergeEnqueueState<T extends DurableState>(current: T | null, incoming: T, item: OutboxItem): T {
  if (!current) return incoming;
  if (isSyntheticDemoSpace(item.spaceId)) {
    // A demo tab may have the static real-space defaults in memory. Never let
    // those stale/default values become writes: merge only the reserved scope.
    const currentDemo = current as unknown as SyntheticDemoDurableState;
    const incomingDemo = incoming as unknown as SyntheticDemoDurableState;
    const prefix = `${SYNTHETIC_DEMO_SPACE.id}:`;
    const incomingMessages = Object.fromEntries(Object.entries(incomingDemo.messages).filter(([scope]) => scope.startsWith(prefix)));
    return {
      ...currentDemo,
      activities: unionRecords(currentDemo.activities, incomingDemo.activities.filter((entry) => isSyntheticDemoSpace(entry.spaceId))),
      agents: unionRecords(currentDemo.agents, incomingDemo.agents.filter((entry) => isSyntheticDemoSpace(entry.spaceId))),
      agentChanges: unionRecords(currentDemo.agentChanges, incomingDemo.agentChanges.filter((entry) => isSyntheticDemoSpace(entry.spaceId))),
      messages: mergeMessages(currentDemo.messages, incomingMessages),
      syntheticDemo: incomingDemo.syntheticDemo,
    } as unknown as T;
  }
  const merged = { ...incoming, ...current } as T;
  merged.activities = unionRecords(current.activities, incoming.activities) as T["activities"];

  const mergedRecord = merged as unknown as Record<string, unknown>;
  const currentRecord = current as unknown as Record<string, unknown>;
  const incomingRecord = incoming as unknown as Record<string, unknown>;
  if ("messages" in incomingRecord || "messages" in currentRecord) {
    mergedRecord.messages = mergeMessages(currentRecord.messages, incomingRecord.messages);
  }
  if (Array.isArray(currentRecord.agentChanges) && Array.isArray(incomingRecord.agentChanges)) {
    mergedRecord.agentChanges = unionRecords(currentRecord.agentChanges, incomingRecord.agentChanges);
  }
  if (Array.isArray(currentRecord.agents) && Array.isArray(incomingRecord.agents)) {
    const agents = unionRecords(currentRecord.agents, incomingRecord.agents);
    if (item.kind === "agent_control") {
      const replacement = incomingRecord.agents.find((value) => {
        const agent = value as Record<string, unknown>;
        return agent.id === item.assignmentId && agent.spaceId === item.spaceId;
      });
      if (replacement) {
        const index = agents.findIndex((value) => {
          const agent = value as Record<string, unknown>;
          return agent.id === item.assignmentId && agent.spaceId === item.spaceId;
        });
        if (index >= 0) agents[index] = replacement;
        else agents.push(replacement);
      }
    }
    mergedRecord.agents = agents;
  }
  return merged;
}

function mergePersistedState<T extends DurableState>(current: T | null, incoming: T): T {
  if (!current) return incoming;
  const merged = { ...current, ...incoming } as T;
  const currentByReceipt = new Map(current.activities.map((activity) => [activity.receipt, activity]));
  const incomingByReceipt = new Map(incoming.activities.map((activity) => [activity.receipt, activity]));
  merged.activities = unionRecords(current.activities, incoming.activities).map((activity) => {
    const prior = currentByReceipt.get(activity.receipt);
    const next = incomingByReceipt.get(activity.receipt);
    if (prior?.syncStatus === "confirmed" || prior?.syncStatus === "denied") return prior;
    return next ?? activity;
  }) as T["activities"];
  const currentRecord = current as unknown as Record<string, unknown>;
  const incomingRecord = incoming as unknown as Record<string, unknown>;
  if ("messages" in incomingRecord || "messages" in currentRecord) {
    (merged as unknown as Record<string, unknown>).messages = mergeMessages(currentRecord.messages, incomingRecord.messages);
  }
  return merged;
}

function isTerminalChange(state: DurableState, item: OutboxItem): boolean {
  if (item.kind === "agent_control") {
    const agentState = state as Partial<DurableAgentState>;
    return agentState.agentChanges?.some((change) => change.id === item.id && change.syncStatus === "confirmed") ?? false;
  }
  return state.activities.some((activity) => activity.receipt === item.id && (activity.syncStatus === "confirmed" || activity.syncStatus === "denied"));
}

function coordinatorKey(profileId: string): string {
  return `${DRAIN_PREFIX}${profileId}`;
}

function markCoordinatorPending(store: IDBObjectStore, profileId: string): Promise<void> {
  return requestValue(store.get(coordinatorKey(profileId)) as IDBRequest<DrainCoordinator | undefined>).then((record) => {
    store.put(record
      ? { ...record, pending: true }
      : { key: coordinatorKey(profileId), profileId, ownerId: null, fence: 0, expiresAt: 0, pending: true } satisfies DrainCoordinator);
  });
}

function itemProfileId(item: OutboxItem): string {
  return item.command.confirmed_by;
}

function announceLocalChange(type: "enqueue" | "state"): void {
  if (typeof window === "undefined" || !("BroadcastChannel" in window)) return;
  const channel = new BroadcastChannel(LOCAL_CHANGE_CHANNEL);
  channel.postMessage({ type });
  channel.close();
}

export async function loadLocalState<T>(): Promise<T | null> {
  if (!hasIndexedDb()) return withFallbackLock(() => readFallback<T>().state);
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STATE_STORE, "readonly");
    const record = await requestValue(transaction.objectStore(STATE_STORE).get("current") as IDBRequest<StoredState<T> | undefined>);
    return record?.value ?? null;
  } finally {
    database.close();
  }
}

/**
 * Reads state, FIFO commands, and the monotonic ordinal from one storage
 * transaction. Drain owners/leases are deliberately transient and excluded.
 */
export async function readLocalRecoverySnapshot<T extends DurableState>(emptyState: T): Promise<LocalRecoverySnapshot<T>> {
  if (!hasIndexedDb()) {
    return withFallbackLock(() => {
      const fallback = readFallback<T>();
      let next = fallback.nextEnqueueOrdinal;
      for (const item of fallback.outbox.filter((candidate) => !Number.isSafeInteger(candidate.enqueueOrdinal)).sort((left, right) => left.queuedAt.localeCompare(right.queuedAt))) {
        next += 1;
        item.enqueueOrdinal = next;
      }
      if (next !== fallback.nextEnqueueOrdinal) writeFallback({ ...fallback, nextEnqueueOrdinal: next });
      return { state: fallback.state ?? emptyState, outbox: orderedOutbox(fallback.outbox), nextEnqueueOrdinal: next };
    });
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction([STATE_STORE, OUTBOX_STORE, META_STORE], "readwrite", { durability: "strict" });
    const stateStore = transaction.objectStore(STATE_STORE);
    const [stored, items, counter] = await Promise.all([
      requestValue(stateStore.get("current") as IDBRequest<StoredState<T> | undefined>),
      normalizeIndexedOutbox(transaction),
      requestValue(transaction.objectStore(META_STORE).get(ORDINAL_KEY) as IDBRequest<CounterRecord | undefined>),
    ]);
    await transactionDone(transaction);
    const next = Math.max(counter?.value ?? 0, ...items.map((item) => Number(item.enqueueOrdinal ?? 0)));
    return { state: stored?.value ?? emptyState, outbox: orderedOutbox(items), nextEnqueueOrdinal: next };
  } finally {
    database.close();
  }
}

/** Empty means no domain state, command, or used FIFO ordinal; leases do not count. */
export async function isLocalRecoveryTargetEmpty(): Promise<boolean> {
  if (!hasIndexedDb()) {
    return withFallbackLock(() => {
      const fallback = readFallback<DurableState>();
      return fallback.state === null && fallback.outbox.length === 0 && fallback.nextEnqueueOrdinal === 0;
    });
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction([STATE_STORE, OUTBOX_STORE, META_STORE], "readonly");
    const [state, outboxCount, counter] = await Promise.all([
      requestValue(transaction.objectStore(STATE_STORE).get("current") as IDBRequest<StoredState<DurableState> | undefined>),
      requestValue(transaction.objectStore(OUTBOX_STORE).count()),
      requestValue(transaction.objectStore(META_STORE).get(ORDINAL_KEY) as IDBRequest<CounterRecord | undefined>),
    ]);
    return !state && outboxCount === 0 && (counter?.value ?? 0) === 0;
  } finally {
    database.close();
  }
}

/** Installs or resumes the one reserved synthetic scope without touching another scope. */
export async function installSyntheticDemo<T extends SyntheticDemoDurableState>(): Promise<T> {
  let installed: T;
  if (!hasIndexedDb()) {
    installed = await withFallbackLock(() => {
      const fallback = readFallback<T>();
      const lifecycle = readFallbackDemoLifecycle();
      const current = fallback.state;
      if (lifecycle?.active && current && isSyntheticDemoSession(current.syntheticDemo)
        && current.syntheticDemo.generation === lifecycle.generation) return current;
      const generation = (lifecycle?.generation ?? 0) + 1;
      const seeded = addSyntheticDemoSeed((current ?? emptySyntheticDemoHostState()) as T, generation);
      let next = fallback.nextEnqueueOrdinal;
      for (const existing of fallback.outbox) next = Math.max(next, Number(existing.enqueueOrdinal ?? 0));
      next += 1;
      const outbox = [
        ...fallback.outbox.filter((item) => !isSyntheticDemoSpace(item.spaceId)),
        { ...seeded.outbox, enqueueOrdinal: next },
      ];
      const nextLifecycle: SyntheticDemoLifecycle = {
        key: SYNTHETIC_DEMO_LIFECYCLE_KEY,
        generation,
        active: true,
        priorStateWasNull: current === null,
      };
      writeFallback({ ...fallback, state: seeded.state, outbox, nextEnqueueOrdinal: next });
      writeFallbackDemoLifecycle(nextLifecycle);
      return seeded.state;
    });
  } else {
    const database = await openDatabase();
    try {
      const transaction = database.transaction([STATE_STORE, OUTBOX_STORE, META_STORE], "readwrite", { durability: "strict" });
      const stateStore = transaction.objectStore(STATE_STORE);
      const outboxStore = transaction.objectStore(OUTBOX_STORE);
      const metaStore = transaction.objectStore(META_STORE);
      const [stored, outbox, counter, lifecycle] = await Promise.all([
        requestValue(stateStore.get("current") as IDBRequest<StoredState<T> | undefined>),
        requestValue(outboxStore.getAll() as IDBRequest<OutboxItem[]>),
        requestValue(metaStore.get(ORDINAL_KEY) as IDBRequest<CounterRecord | undefined>),
        requestValue(metaStore.get(SYNTHETIC_DEMO_LIFECYCLE_KEY) as IDBRequest<SyntheticDemoLifecycle | undefined>),
      ]);
      if (lifecycle?.active && stored && isSyntheticDemoSession(stored.value.syntheticDemo)
        && stored.value.syntheticDemo.generation === lifecycle.generation) {
        installed = stored.value;
        await transactionDone(transaction);
      } else {
        const generation = (lifecycle?.generation ?? 0) + 1;
        const seeded = addSyntheticDemoSeed((stored?.value ?? emptySyntheticDemoHostState()) as T, generation);
        for (const item of outbox.filter((candidate) => isSyntheticDemoSpace(candidate.spaceId))) outboxStore.delete(item.id);
        const next = Math.max(counter?.value ?? 0, ...outbox.map((item) => Number(item.enqueueOrdinal ?? 0))) + 1;
        outboxStore.put({ ...seeded.outbox, enqueueOrdinal: next });
        stateStore.put({ key: "current", value: seeded.state, updatedAt: new Date().toISOString() } satisfies StoredState<T>);
        metaStore.put({ key: ORDINAL_KEY, value: next } satisfies CounterRecord);
        metaStore.put({
          key: SYNTHETIC_DEMO_LIFECYCLE_KEY,
          generation,
          active: true,
          priorStateWasNull: !stored,
        } satisfies SyntheticDemoLifecycle);
        installed = seeded.state;
        await transactionDone(transaction);
      }
    } finally {
      database.close();
    }
  }
  announceLocalChange("state");
  return installed;
}

/** Marks the local export outcome while fencing stale tabs by demo generation. */
export async function markSyntheticDemoBackupExported<T extends SyntheticDemoDurableState>(generation: number): Promise<T> {
  let updated: T;
  if (!hasIndexedDb()) {
    updated = await withFallbackLock(() => {
      const fallback = readFallback<T>();
      const lifecycle = readFallbackDemoLifecycle();
      const session = assertActiveSyntheticDemo(fallback.state, { ...createSyntheticDemoSeed(generation).outbox, demoGeneration: generation }, lifecycle);
      const state = { ...fallback.state, syntheticDemo: { ...session, backupExported: true } } as T;
      writeFallback({ ...fallback, state });
      return state;
    });
  } else {
    const database = await openDatabase();
    try {
      const transaction = database.transaction([STATE_STORE, META_STORE], "readwrite", { durability: "strict" });
      const stateStore = transaction.objectStore(STATE_STORE);
      const metaStore = transaction.objectStore(META_STORE);
      const [stored, lifecycle] = await Promise.all([
        requestValue(stateStore.get("current") as IDBRequest<StoredState<T> | undefined>),
        requestValue(metaStore.get(SYNTHETIC_DEMO_LIFECYCLE_KEY) as IDBRequest<SyntheticDemoLifecycle | undefined>),
      ]);
      const session = assertActiveSyntheticDemo(stored?.value ?? null, { ...createSyntheticDemoSeed(generation).outbox, demoGeneration: generation }, lifecycle);
      updated = { ...stored!.value, syntheticDemo: { ...session, backupExported: true } };
      stateStore.put({ key: "current", value: updated, updatedAt: new Date().toISOString() } satisfies StoredState<T>);
      await transactionDone(transaction);
    } finally {
      database.close();
    }
  }
  announceLocalChange("state");
  return updated;
}

/**
 * Deletes only the compile-time reserved demo scope. The generation fence makes
 * a stale tab lose instead of resurrecting demo records after reset.
 */
export async function resetSyntheticDemo<T extends SyntheticDemoDurableState>(expectedGeneration: number): Promise<SyntheticDemoResetResult> {
  let result: SyntheticDemoResetResult;
  if (!hasIndexedDb()) {
    result = await withFallbackLock(() => {
      const fallback = readFallback<T>();
      const lifecycle = readFallbackDemoLifecycle();
      if ((lifecycle?.generation ?? 0) > expectedGeneration) return "newer-session";
      if (!lifecycle?.active || lifecycle.generation !== expectedGeneration || !fallback.state
        || !isSyntheticDemoSession(fallback.state.syntheticDemo) || fallback.state.syntheticDemo.generation !== expectedGeneration) return "already-reset";
      const clean = withoutSyntheticDemoScope(fallback.state);
      const state = lifecycle.priorStateWasNull && isEmptyAfterSyntheticDemo(clean) ? null : clean;
      writeFallback({ ...fallback, state, outbox: fallback.outbox.filter((item) => !isSyntheticDemoSpace(item.spaceId)) });
      writeFallbackDemoLifecycle({ ...lifecycle, active: false });
      return "reset";
    });
  } else {
    const database = await openDatabase();
    try {
      const transaction = database.transaction([STATE_STORE, OUTBOX_STORE, META_STORE], "readwrite", { durability: "strict" });
      const stateStore = transaction.objectStore(STATE_STORE);
      const outboxStore = transaction.objectStore(OUTBOX_STORE);
      const metaStore = transaction.objectStore(META_STORE);
      const [stored, outbox, lifecycle] = await Promise.all([
        requestValue(stateStore.get("current") as IDBRequest<StoredState<T> | undefined>),
        requestValue(outboxStore.getAll() as IDBRequest<OutboxItem[]>),
        requestValue(metaStore.get(SYNTHETIC_DEMO_LIFECYCLE_KEY) as IDBRequest<SyntheticDemoLifecycle | undefined>),
      ]);
      if ((lifecycle?.generation ?? 0) > expectedGeneration) {
        result = "newer-session";
      } else if (!lifecycle?.active || lifecycle.generation !== expectedGeneration || !stored
        || !isSyntheticDemoSession(stored.value.syntheticDemo) || stored.value.syntheticDemo.generation !== expectedGeneration) {
        result = "already-reset";
      } else {
        const clean = withoutSyntheticDemoScope(stored.value);
        if (lifecycle.priorStateWasNull && isEmptyAfterSyntheticDemo(clean)) stateStore.delete("current");
        else stateStore.put({ key: "current", value: clean, updatedAt: new Date().toISOString() } satisfies StoredState<T>);
        for (const item of outbox.filter((candidate) => isSyntheticDemoSpace(candidate.spaceId))) outboxStore.delete(item.id);
        metaStore.put({ ...lifecycle, active: false } satisfies SyntheticDemoLifecycle);
        result = "reset";
      }
      await transactionDone(transaction);
    } finally {
      database.close();
    }
  }
  if (result !== "newer-session") announceLocalChange("state");
  return result;
}

/**
 * Restores only into a logically empty profile. IndexedDB publishes state,
 * outbox, and FIFO metadata in one strict transaction; localStorage publishes
 * one envelope. Any pre-commit failure leaves the prior bytes/logical facts.
 */
export async function restoreLocalRecoverySnapshot<T extends DurableState>(
  snapshot: LocalRecoverySnapshot<T>,
  options: LocalRestoreOptions = {},
): Promise<void> {
  if (!Number.isSafeInteger(snapshot.nextEnqueueOrdinal) || snapshot.nextEnqueueOrdinal < 0) {
    throw new Error("La secuencia local del respaldo no es segura");
  }
  if (!hasIndexedDb()) {
    await withFallbackLock(() => {
      const fallback = readFallback<T>();
      if (fallback.state !== null || fallback.outbox.length > 0 || fallback.nextEnqueueOrdinal !== 0) {
        throw new Error("Este perfil local ya contiene datos. El restore solo funciona en un perfil nuevo y vacío; no mezcla ni reemplaza historial.");
      }
      if (options.conformanceFault === "before_commit") throw new Error("Interrupción de prueba antes del commit local");
      writeFallback({ state: snapshot.state, outbox: snapshot.outbox, nextEnqueueOrdinal: snapshot.nextEnqueueOrdinal, coordinators: {} });
    });
    announceLocalChange("state");
    return;
  }

  const database = await openDatabase();
  try {
    const transaction = database.transaction([STATE_STORE, OUTBOX_STORE, META_STORE], "readwrite", { durability: "strict" });
    const done = transactionDone(transaction);
    try {
      const stateStore = transaction.objectStore(STATE_STORE);
      const outboxStore = transaction.objectStore(OUTBOX_STORE);
      const metaStore = transaction.objectStore(META_STORE);
      const [stored, outboxCount, counter] = await Promise.all([
        requestValue(stateStore.get("current") as IDBRequest<StoredState<T> | undefined>),
        requestValue(outboxStore.count()),
        requestValue(metaStore.get(ORDINAL_KEY) as IDBRequest<CounterRecord | undefined>),
      ]);
      if (stored || outboxCount > 0 || (counter?.value ?? 0) > 0) {
        throw new Error("Este perfil local ya contiene datos. El restore solo funciona en un perfil nuevo y vacío; no mezcla ni reemplaza historial.");
      }
      stateStore.put({ key: "current", value: snapshot.state, updatedAt: new Date().toISOString() } satisfies StoredState<T>);
      for (const item of snapshot.outbox) outboxStore.put(item);
      // Schema journals are owned by local-migrations and must survive restore.
      // The empty-target check proves there are no durable scheduler records;
      // replace only the logical FIFO counter instead of clearing metadata.
      metaStore.delete(ORDINAL_KEY);
      if (snapshot.nextEnqueueOrdinal > 0) metaStore.put({ key: ORDINAL_KEY, value: snapshot.nextEnqueueOrdinal } satisfies CounterRecord);
      if (options.conformanceFault === "before_commit") throw new Error("Interrupción de prueba antes del commit local");
      await done;
    } catch (error) {
      try { transaction.abort(); } catch { /* The transaction may already have aborted. */ }
      await done.catch(() => undefined);
      throw error;
    }
  } finally {
    database.close();
  }
  announceLocalChange("state");
}

/** Saves UI state without requeuing commands and never demotes terminal activity. */
export async function persistLocalState<T extends DurableState>(state: T): Promise<void> {
  if (!hasIndexedDb()) {
    await withFallbackLock(() => {
      const fallback = readFallback<T>();
      writeFallback({ ...fallback, state: mergePersistedState(fallback.state, fenceSyntheticDemoFromIncoming(state, readFallbackDemoLifecycle())) });
    });
    return;
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction([STATE_STORE, META_STORE], "readwrite", { durability: "strict" });
    const store = transaction.objectStore(STATE_STORE);
    const [current, lifecycle] = await Promise.all([
      requestValue(store.get("current") as IDBRequest<StoredState<T> | undefined>),
      requestValue(transaction.objectStore(META_STORE).get(SYNTHETIC_DEMO_LIFECYCLE_KEY) as IDBRequest<SyntheticDemoLifecycle | undefined>),
    ]);
    store.put({ key: "current", value: mergePersistedState(current?.value ?? null, fenceSyntheticDemoFromIncoming(state, lifecycle)), updatedAt: new Date().toISOString() } satisfies StoredState<T>);
    await transactionDone(transaction);
  } finally {
    database.close();
  }
  announceLocalChange("state");
}

/**
 * Transactional read-modify-write: a stale tab adds its own normalized records
 * instead of replacing records committed by another tab. The command receives
 * its durable monotonic ordinal in the same transaction.
 */
export async function enqueueLocalChange<T extends DurableState>(state: T, item: OutboxItem): Promise<T> {
  let committed: T;
  if (!hasIndexedDb()) {
    committed = await withFallbackLock(() => {
      const fallback = readFallback<T>();
      const demoLifecycle = readFallbackDemoLifecycle();
      if (isSyntheticDemoSpace(item.spaceId)) {
        assertActiveSyntheticDemo(fallback.state as unknown as SyntheticDemoDurableState | null, item, demoLifecycle);
      }
      const fencedState = fenceSyntheticDemoFromIncoming(state, demoLifecycle);
      let nextOrdinal = fallback.nextEnqueueOrdinal;
      for (const legacy of fallback.outbox.filter((candidate) => !Number.isSafeInteger(candidate.enqueueOrdinal)).sort((left, right) => left.queuedAt.localeCompare(right.queuedAt))) {
        nextOrdinal += 1;
        legacy.enqueueOrdinal = nextOrdinal;
      }
      const merged = mergeEnqueueState(fallback.state, fencedState, item);
      const existing = fallback.outbox.find((candidate) => candidate.id === item.id);
      const ordinal = existing?.enqueueOrdinal ?? nextOrdinal + 1;
      const queued = existing ?? { ...item, enqueueOrdinal: ordinal };
      const outbox = isTerminalChange(merged, item)
        ? fallback.outbox.filter((candidate) => candidate.id !== item.id)
        : [...fallback.outbox.filter((candidate) => candidate.id !== item.id), queued];
      const profileId = itemProfileId(item);
      const key = coordinatorKey(profileId);
      const coordinator = fallback.coordinators[key];
      const coordinators = isSyntheticDemoSpace(item.spaceId) ? fallback.coordinators : {
        ...fallback.coordinators,
        [key]: coordinator
          ? { ...coordinator, pending: true }
          : { key, profileId, ownerId: null, fence: 0, expiresAt: 0, pending: true },
      };
      writeFallback({
        state: merged,
        outbox,
        nextEnqueueOrdinal: Math.max(nextOrdinal, ordinal),
        coordinators,
      });
      return merged;
    });
  } else {
    const database = await openDatabase();
    try {
      const transaction = database.transaction([STATE_STORE, OUTBOX_STORE, META_STORE], "readwrite", { durability: "strict" });
      const stateStore = transaction.objectStore(STATE_STORE);
      const outboxStore = transaction.objectStore(OUTBOX_STORE);
      const metaStore = transaction.objectStore(META_STORE);
      const [stored, existingItems, counter, demoLifecycle] = await Promise.all([
        requestValue(stateStore.get("current") as IDBRequest<StoredState<T> | undefined>),
        requestValue(outboxStore.getAll() as IDBRequest<OutboxItem[]>),
        requestValue(metaStore.get(ORDINAL_KEY) as IDBRequest<CounterRecord | undefined>),
        requestValue(metaStore.get(SYNTHETIC_DEMO_LIFECYCLE_KEY) as IDBRequest<SyntheticDemoLifecycle | undefined>),
      ]);
      if (isSyntheticDemoSpace(item.spaceId)) {
        assertActiveSyntheticDemo(stored?.value as unknown as SyntheticDemoDurableState | null, item, demoLifecycle);
      }
      let nextOrdinal = Math.max(
        counter?.value ?? 0,
        ...existingItems.map((candidate) => Number.isSafeInteger(candidate.enqueueOrdinal) ? Number(candidate.enqueueOrdinal) : 0),
      );
      // All legacy commands predate this enqueue. Normalize them first so a
      // post-upgrade command can never jump ahead of an old outbox record.
      for (const legacy of existingItems.filter((candidate) => !Number.isSafeInteger(candidate.enqueueOrdinal)).sort((left, right) => left.queuedAt.localeCompare(right.queuedAt))) {
        nextOrdinal += 1;
        legacy.enqueueOrdinal = nextOrdinal;
        outboxStore.put(legacy);
      }
      const existing = existingItems.find((candidate) => candidate.id === item.id);
      committed = mergeEnqueueState(stored?.value ?? null, fenceSyntheticDemoFromIncoming(state, demoLifecycle), item);
      stateStore.put({ key: "current", value: committed, updatedAt: new Date().toISOString() } satisfies StoredState<T>);
      if (!existing && !isTerminalChange(committed, item)) {
        nextOrdinal += 1;
        outboxStore.put({ ...item, enqueueOrdinal: nextOrdinal });
      }
      if (nextOrdinal !== (counter?.value ?? 0)) metaStore.put({ key: ORDINAL_KEY, value: nextOrdinal } satisfies CounterRecord);
      if (!isSyntheticDemoSpace(item.spaceId)) await markCoordinatorPending(metaStore, itemProfileId(item));
      await transactionDone(transaction);
    } finally {
      database.close();
    }
  }
  announceLocalChange("enqueue");
  return committed;
}

function orderedOutbox(items: OutboxItem[]): OutboxItem[] {
  return items.slice().sort((left, right) => Number(left.enqueueOrdinal) - Number(right.enqueueOrdinal));
}

async function normalizeIndexedOutbox(transaction: IDBTransaction): Promise<OutboxItem[]> {
  const outboxStore = transaction.objectStore(OUTBOX_STORE);
  const metaStore = transaction.objectStore(META_STORE);
  const [items, counter] = await Promise.all([
    requestValue(outboxStore.getAll() as IDBRequest<OutboxItem[]>),
    requestValue(metaStore.get(ORDINAL_KEY) as IDBRequest<CounterRecord | undefined>),
  ]);
  let next = Math.max(counter?.value ?? 0, ...items.map((item) => Number.isSafeInteger(item.enqueueOrdinal) ? Number(item.enqueueOrdinal) : 0));
  // Legacy v1 records did not contain enough information to reconstruct ties.
  // queuedAt is the only historical ordering fact; UUIDs are intentionally not
  // used. Every v2 enqueue gets a unique transactional ordinal.
  for (const item of items.filter((candidate) => !Number.isSafeInteger(candidate.enqueueOrdinal)).sort((left, right) => left.queuedAt.localeCompare(right.queuedAt))) {
    next += 1;
    item.enqueueOrdinal = next;
    outboxStore.put(item);
  }
  if (next !== (counter?.value ?? 0)) metaStore.put({ key: ORDINAL_KEY, value: next } satisfies CounterRecord);
  return items;
}

export async function listOutbox(spaceId?: string): Promise<OutboxItem[]> {
  if (!hasIndexedDb()) {
    return withFallbackLock(() => {
      const fallback = readFallback<DurableState>();
      let next = fallback.nextEnqueueOrdinal;
      for (const item of fallback.outbox.filter((candidate) => !Number.isSafeInteger(candidate.enqueueOrdinal)).sort((left, right) => left.queuedAt.localeCompare(right.queuedAt))) {
        next += 1;
        item.enqueueOrdinal = next;
      }
      if (next !== fallback.nextEnqueueOrdinal) writeFallback({ ...fallback, nextEnqueueOrdinal: next });
      return orderedOutbox(fallback.outbox.filter((item) => !spaceId || item.spaceId === spaceId));
    });
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction([OUTBOX_STORE, META_STORE], "readwrite", { durability: "strict" });
    const items = await normalizeIndexedOutbox(transaction);
    await transactionDone(transaction);
    return orderedOutbox(items.filter((item) => !spaceId || item.spaceId === spaceId));
  } finally {
    database.close();
  }
}

function confirmedState<T extends DurableState>(state: T, item: FinancialOutboxItem, ack: SyncAck): T {
  return {
    ...state,
    activities: state.activities.map((activity) => activity.receipt === item.id && activity.syncStatus !== "denied" ? {
      ...activity,
      syncStatus: "confirmed" as const,
      syncError: undefined,
      remoteEventId: ack.accepted_event.id,
      remoteReceiptId: ack.receipt.id,
      remoteSequence: ack.accepted_event.sequence,
      remoteEvent: ack.accepted_event,
      remoteReceipt: ack.receipt,
    } : activity),
  };
}

function isMatchingConfirmation(state: DurableState, item: FinancialOutboxItem, ack: SyncAck): boolean {
  const activity = state.activities.find((candidate) => candidate.receipt === item.id);
  if (activity?.syncStatus !== "confirmed") return false;
  if (
    (activity.remoteEventId && activity.remoteEventId !== ack.accepted_event.id)
    || (activity.remoteReceiptId && activity.remoteReceiptId !== ack.receipt.id)
    || (activity.remoteSequence && activity.remoteSequence !== ack.accepted_event.sequence)
    || (activity.remoteEvent && (
      activity.remoteEvent.space_id !== ack.accepted_event.space_id
      || activity.remoteEvent.agent_assignment_id !== ack.accepted_event.agent_assignment_id
      || activity.remoteEvent.command_key !== ack.accepted_event.command_key
      || activity.remoteEvent.kind !== ack.accepted_event.kind
      || activity.remoteEvent.amount !== ack.accepted_event.amount
      || activity.remoteEvent.description !== ack.accepted_event.description
      || activity.remoteEvent.person !== ack.accepted_event.person
      || activity.remoteEvent.payment_method !== ack.accepted_event.payment_method
    ))
    || (activity.remoteReceipt && (
      activity.remoteReceipt.command_key !== ack.receipt.command_key
      || activity.remoteReceipt.space_id !== ack.receipt.space_id
      || activity.remoteReceipt.agent_assignment_id !== ack.receipt.agent_assignment_id
      || activity.remoteReceipt.ledger_event_id !== ack.receipt.ledger_event_id
      || activity.remoteReceipt.kind !== ack.receipt.kind
      || activity.remoteReceipt.amount !== ack.receipt.amount
      || activity.remoteReceipt.payment_method !== ack.receipt.payment_method
    ))
  ) throw new Error("La confirmación duplicada contradice el registro económico confirmado");
  return true;
}

/** Revalidates and atomically records confirmation before removing the durable command. */
export async function acknowledgeOutboxItem<T extends DurableState>(item: FinancialOutboxItem, ack: SyncAck): Promise<boolean> {
  validateAck(item, ack);
  if (!hasIndexedDb()) {
    return withFallbackLock(() => {
      const fallback = readFallback<T>();
      if (!fallback.state) throw new Error("El registro local no existe");
      const queued = fallback.outbox.find((candidate) => candidate.id === item.id);
      if (!queued) {
        if (isMatchingConfirmation(fallback.state, item, ack)) return false;
        throw new Error("El registro ya no está en la cola local");
      }
      if (queued.kind === "agent_control") throw new Error("El registro en cola tiene otro tipo");
      validateAck(queued, ack);
      writeFallback({
        ...fallback,
        state: confirmedState(fallback.state, queued, ack),
        outbox: fallback.outbox.filter((candidate) => candidate.id !== item.id),
      });
      announceLocalChange("state");
      return true;
    });
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction([STATE_STORE, OUTBOX_STORE], "readwrite", { durability: "strict" });
    const stateStore = transaction.objectStore(STATE_STORE);
    const outboxStore = transaction.objectStore(OUTBOX_STORE);
    const [stored, queued] = await Promise.all([
      requestValue(stateStore.get("current") as IDBRequest<StoredState<T> | undefined>),
      requestValue(outboxStore.get(item.id) as IDBRequest<OutboxItem | undefined>),
    ]);
    if (!stored) throw new Error("El registro local no existe");
    if (!queued) {
      if (isMatchingConfirmation(stored.value, item, ack)) {
        await transactionDone(transaction);
        return false;
      }
      throw new Error("El registro ya no está en la cola local");
    }
    if (queued.kind === "agent_control") throw new Error("El registro en cola tiene otro tipo");
    validateAck(queued, ack);
    stateStore.put({ key: "current", value: confirmedState(stored.value, queued, ack), updatedAt: new Date().toISOString() } satisfies StoredState<T>);
    outboxStore.delete(item.id);
    await transactionDone(transaction);
    announceLocalChange("state");
    return true;
  } finally {
    database.close();
  }
}

export async function acknowledgeDeniedOutboxItem<T extends DurableState>(item: FinancialOutboxItem, receipt: DenialReceipt): Promise<boolean> {
  validateDenialReceipt(item, receipt);
  const update = (state: T): T => ({
    ...state,
    activities: state.activities.map((activity) => activity.receipt === item.id && activity.syncStatus !== "confirmed"
      ? { ...activity, syncStatus: "denied" as const, syncError: receipt.message, denialReceipt: receipt }
      : activity),
  });
  if (!hasIndexedDb()) {
    return withFallbackLock(() => {
      const fallback = readFallback<T>();
      if (!fallback.state) throw new Error("El registro local no existe");
      const queued = fallback.outbox.find((candidate) => candidate.id === item.id);
      if (!queued) {
        const terminal = fallback.state.activities.some((activity) => activity.receipt === item.id && (activity.syncStatus === "confirmed" || activity.syncStatus === "denied"));
        if (terminal) return false;
        throw new Error("El registro ya no está en la cola local");
      }
      writeFallback({ ...fallback, state: update(fallback.state), outbox: fallback.outbox.filter((candidate) => candidate.id !== item.id) });
      announceLocalChange("state");
      return true;
    });
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction([STATE_STORE, OUTBOX_STORE], "readwrite", { durability: "strict" });
    const stateStore = transaction.objectStore(STATE_STORE);
    const outboxStore = transaction.objectStore(OUTBOX_STORE);
    const [stored, queued] = await Promise.all([
      requestValue(stateStore.get("current") as IDBRequest<StoredState<T> | undefined>),
      requestValue(outboxStore.get(item.id) as IDBRequest<OutboxItem | undefined>),
    ]);
    if (!stored) throw new Error("El registro local no existe");
    if (!queued) {
      const terminal = stored.value.activities.some((activity) => activity.receipt === item.id && (activity.syncStatus === "confirmed" || activity.syncStatus === "denied"));
      if (terminal) {
        await transactionDone(transaction);
        return false;
      }
      throw new Error("El registro ya no está en la cola local");
    }
    if (queued.kind === "agent_control") throw new Error("El registro en cola tiene otro tipo");
    validateDenialReceipt(queued, receipt);
    stateStore.put({ key: "current", value: update(stored.value), updatedAt: new Date().toISOString() } satisfies StoredState<T>);
    outboxStore.delete(item.id);
    await transactionDone(transaction);
    announceLocalChange("state");
    return true;
  } finally {
    database.close();
  }
}

export async function acknowledgeAgentControl<T extends DurableAgentState>(item: AgentControlOutboxItem, ack: AgentControlAck): Promise<boolean> {
  validateControlAck(item, ack);
  const update = (state: T): T => ({
    ...state,
    agents: state.agents.map((agent) => agent.id === item.assignmentId && agent.spaceId === item.spaceId && (!agent.pendingChangeId || agent.pendingChangeId === item.id)
      ? { ...agent, syncStatus: "confirmed" as const, syncError: undefined, remoteReceiptId: ack.receipt.id, pendingChangeId: undefined }
      : agent),
    agentChanges: state.agentChanges.map((change) => change.id === item.id
      ? { ...change, syncStatus: "confirmed" as const, syncError: undefined, remoteReceiptId: ack.receipt.id }
      : change),
  });
  const alreadyConfirmed = (state: T) => state.agentChanges.some((change) => change.id === item.id && change.syncStatus === "confirmed");
  if (!hasIndexedDb()) {
    return withFallbackLock(() => {
      const fallback = readFallback<T>();
      if (!fallback.state) throw new Error("El cambio de control local no existe");
      const queued = fallback.outbox.find((candidate) => candidate.id === item.id);
      if (!queued) {
        if (alreadyConfirmed(fallback.state)) return false;
        throw new Error("El cambio de control ya no está en la cola local");
      }
      if (queued.kind !== "agent_control") throw new Error("El cambio en cola tiene otro tipo");
      validateControlAck(queued, ack);
      writeFallback({ ...fallback, state: update(fallback.state), outbox: fallback.outbox.filter((candidate) => candidate.id !== item.id) });
      announceLocalChange("state");
      return true;
    });
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction([STATE_STORE, OUTBOX_STORE], "readwrite", { durability: "strict" });
    const stateStore = transaction.objectStore(STATE_STORE);
    const outboxStore = transaction.objectStore(OUTBOX_STORE);
    const [stored, queued] = await Promise.all([
      requestValue(stateStore.get("current") as IDBRequest<StoredState<T> | undefined>),
      requestValue(outboxStore.get(item.id) as IDBRequest<OutboxItem | undefined>),
    ]);
    if (!stored) throw new Error("El cambio de control local no existe");
    if (!queued) {
      if (alreadyConfirmed(stored.value)) {
        await transactionDone(transaction);
        return false;
      }
      throw new Error("El cambio de control ya no está en la cola local");
    }
    if (queued.kind !== "agent_control") throw new Error("El cambio en cola tiene otro tipo");
    validateControlAck(queued, ack);
    stateStore.put({ key: "current", value: update(stored.value), updatedAt: new Date().toISOString() } satisfies StoredState<T>);
    outboxStore.delete(item.id);
    await transactionDone(transaction);
    announceLocalChange("state");
    return true;
  } finally {
    database.close();
  }
}

export async function markAgentControlError<T extends DurableAgentState>(item: AgentControlOutboxItem, message: string): Promise<boolean> {
  const update = (state: T): T => ({
    ...state,
    agents: state.agents.map((agent) => agent.id === item.assignmentId && agent.spaceId === item.spaceId && agent.pendingChangeId === item.id && agent.syncStatus !== "confirmed"
      ? { ...agent, syncStatus: "error" as const, syncError: message }
      : agent),
    agentChanges: state.agentChanges.map((change) => change.id === item.id && change.syncStatus !== "confirmed"
      ? { ...change, syncStatus: "error" as const, syncError: message }
      : change),
  });
  if (!hasIndexedDb()) {
    return withFallbackLock(() => {
      const fallback = readFallback<T>();
      if (!fallback.state || !fallback.outbox.some((candidate) => candidate.id === item.id && candidate.kind === "agent_control")) return false;
      writeFallback({ ...fallback, state: update(fallback.state) });
      announceLocalChange("state");
      return true;
    });
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction([STATE_STORE, OUTBOX_STORE], "readwrite", { durability: "strict" });
    const stateStore = transaction.objectStore(STATE_STORE);
    const outboxStore = transaction.objectStore(OUTBOX_STORE);
    const [stored, queued] = await Promise.all([
      requestValue(stateStore.get("current") as IDBRequest<StoredState<T> | undefined>),
      requestValue(outboxStore.get(item.id) as IDBRequest<OutboxItem | undefined>),
    ]);
    if (stored && queued?.kind === "agent_control") {
      stateStore.put({ key: "current", value: update(stored.value), updatedAt: new Date().toISOString() } satisfies StoredState<T>);
    }
    await transactionDone(transaction);
    if (stored && queued?.kind === "agent_control") announceLocalChange("state");
    return Boolean(stored && queued?.kind === "agent_control");
  } finally {
    database.close();
  }
}

export async function markOutboxError<T extends DurableState>(item: FinancialOutboxItem, message: string): Promise<boolean> {
  const update = (state: T): T => ({
    ...state,
    activities: state.activities.map((activity) => activity.receipt === item.id && activity.syncStatus !== "confirmed" && activity.syncStatus !== "denied"
      ? { ...activity, syncStatus: "error" as const, syncError: message }
      : activity),
  });
  if (!hasIndexedDb()) {
    return withFallbackLock(() => {
      const fallback = readFallback<T>();
      if (!fallback.state || !fallback.outbox.some((candidate) => candidate.id === item.id && candidate.kind !== "agent_control")) return false;
      writeFallback({ ...fallback, state: update(fallback.state) });
      announceLocalChange("state");
      return true;
    });
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction([STATE_STORE, OUTBOX_STORE], "readwrite", { durability: "strict" });
    const stateStore = transaction.objectStore(STATE_STORE);
    const outboxStore = transaction.objectStore(OUTBOX_STORE);
    const [stored, queued] = await Promise.all([
      requestValue(stateStore.get("current") as IDBRequest<StoredState<T> | undefined>),
      requestValue(outboxStore.get(item.id) as IDBRequest<OutboxItem | undefined>),
    ]);
    if (stored && queued && queued.kind !== "agent_control") {
      stateStore.put({ key: "current", value: update(stored.value), updatedAt: new Date().toISOString() } satisfies StoredState<T>);
    }
    await transactionDone(transaction);
    if (stored && queued && queued.kind !== "agent_control") announceLocalChange("state");
    return Boolean(stored && queued && queued.kind !== "agent_control");
  } finally {
    database.close();
  }
}

export async function requestDrainLease(profileId: string, ownerId: string, leaseMs: number, now = Date.now()): Promise<DrainLease | null> {
  const key = coordinatorKey(profileId);
  const acquire = (record: DrainCoordinator | undefined): { record: DrainCoordinator; lease: DrainLease | null } => {
    if (record?.ownerId && record.expiresAt > now) return { record: { ...record, pending: true }, lease: null };
    const fence = (record?.fence ?? 0) + 1;
    return {
      record: { key, profileId, ownerId, fence, expiresAt: now + leaseMs, pending: false },
      lease: { profileId, ownerId, fence },
    };
  };
  if (!hasIndexedDb()) {
    return withFallbackLock(() => {
      const fallback = readFallback<DurableState>();
      const result = acquire(fallback.coordinators[key]);
      writeFallback({ ...fallback, coordinators: { ...fallback.coordinators, [key]: result.record } });
      return result.lease;
    });
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction(META_STORE, "readwrite", { durability: "strict" });
    const store = transaction.objectStore(META_STORE);
    const record = await requestValue(store.get(key) as IDBRequest<DrainCoordinator | undefined>);
    const result = acquire(record);
    store.put(result.record);
    await transactionDone(transaction);
    return result.lease;
  } finally {
    database.close();
  }
}

export async function renewDrainLease(lease: DrainLease, leaseMs: number, now = Date.now()): Promise<boolean> {
  const key = coordinatorKey(lease.profileId);
  const renew = (record: DrainCoordinator | undefined): DrainCoordinator | null => (
    record?.ownerId === lease.ownerId && record.fence === lease.fence
      ? { ...record, expiresAt: now + leaseMs }
      : null
  );
  if (!hasIndexedDb()) {
    return withFallbackLock(() => {
      const fallback = readFallback<DurableState>();
      const record = renew(fallback.coordinators[key]);
      if (!record) return false;
      writeFallback({ ...fallback, coordinators: { ...fallback.coordinators, [key]: record } });
      return true;
    });
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction(META_STORE, "readwrite", { durability: "strict" });
    const store = transaction.objectStore(META_STORE);
    const current = await requestValue(store.get(key) as IDBRequest<DrainCoordinator | undefined>);
    const record = renew(current);
    if (record) store.put(record);
    await transactionDone(transaction);
    return Boolean(record);
  } finally {
    database.close();
  }
}

export async function finishDrainPass(lease: DrainLease, leaseMs: number, now = Date.now()): Promise<DrainCompletion> {
  const key = coordinatorKey(lease.profileId);
  const finish = (record: DrainCoordinator | undefined): { record?: DrainCoordinator; completion: DrainCompletion } => {
    if (record?.ownerId !== lease.ownerId || record.fence !== lease.fence) return { completion: "lost" };
    if (record.pending) return { record: { ...record, pending: false, expiresAt: now + leaseMs }, completion: "rerun" };
    return { record: { ...record, ownerId: null, expiresAt: 0 }, completion: "released" };
  };
  if (!hasIndexedDb()) {
    return withFallbackLock(() => {
      const fallback = readFallback<DurableState>();
      const result = finish(fallback.coordinators[key]);
      if (result.record) writeFallback({ ...fallback, coordinators: { ...fallback.coordinators, [key]: result.record } });
      return result.completion;
    });
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction(META_STORE, "readwrite", { durability: "strict" });
    const store = transaction.objectStore(META_STORE);
    const current = await requestValue(store.get(key) as IDBRequest<DrainCoordinator | undefined>);
    const result = finish(current);
    if (result.record) store.put(result.record);
    await transactionDone(transaction);
    return result.completion;
  } finally {
    database.close();
  }
}

export async function abandonDrainLease(lease: DrainLease): Promise<boolean> {
  const key = coordinatorKey(lease.profileId);
  const abandon = (record: DrainCoordinator | undefined): DrainCoordinator | undefined => (
    record?.ownerId === lease.ownerId && record.fence === lease.fence
      ? { ...record, ownerId: null, expiresAt: 0 }
      : undefined
  );
  if (!hasIndexedDb()) {
    return withFallbackLock(() => {
      const fallback = readFallback<DurableState>();
      const record = abandon(fallback.coordinators[key]);
      if (record) writeFallback({ ...fallback, coordinators: { ...fallback.coordinators, [key]: record } });
      return record?.pending ?? false;
    });
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction(META_STORE, "readwrite", { durability: "strict" });
    const store = transaction.objectStore(META_STORE);
    const current = await requestValue(store.get(key) as IDBRequest<DrainCoordinator | undefined>);
    const record = abandon(current);
    if (record) store.put(record);
    await transactionDone(transaction);
    return record?.pending ?? false;
  } finally {
    database.close();
  }
}
