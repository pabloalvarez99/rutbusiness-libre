import { validateAck, validateControlAck, validateDenialReceipt } from "./sync-contract.ts";
import type {
  AgentControlAck,
  AgentControlOutboxItem,
  DenialReceipt,
  FinancialOutboxItem,
  OutboxItem,
  SyncAck,
} from "./sync-contract.ts";

const DATABASE = "rutbusiness-local-v1";
const STATE_STORE = "state";
const OUTBOX_STORE = "outbox";
const FALLBACK_KEY = "rutbusiness.local.v2";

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
  agents: Array<{ id: string; spaceId: string; syncStatus: SyncState; syncError?: string; remoteReceiptId?: string }>;
  agentChanges: Array<{ id: string; spaceId: string; assignmentId: string; syncStatus: SyncState; syncError?: string; remoteReceiptId?: string }>;
};
type StoredState<T> = { key: "current"; value: T; updatedAt: string };
type FallbackEnvelope<T> = { state: T | null; outbox: OutboxItem[] };

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STATE_STORE)) database.createObjectStore(STATE_STORE, { keyPath: "key" });
      if (!database.objectStoreNames.contains(OUTBOX_STORE)) {
        const outbox = database.createObjectStore(OUTBOX_STORE, { keyPath: "id" });
        outbox.createIndex("spaceId", "spaceId", { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("No se pudo abrir IndexedDB"));
    request.onblocked = () => reject(new Error("La actualización del almacenamiento local está bloqueada"));
  });
}

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Falló una lectura local"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Falló una escritura local"));
    transaction.onabort = () => reject(transaction.error ?? new Error("Se canceló una escritura local"));
  });
}

function readFallback<T>(): FallbackEnvelope<T> {
  const raw = localStorage.getItem(FALLBACK_KEY);
  return raw ? JSON.parse(raw) as FallbackEnvelope<T> : { state: null, outbox: [] };
}

function writeFallback<T>(envelope: FallbackEnvelope<T>): void {
  localStorage.setItem(FALLBACK_KEY, JSON.stringify(envelope));
}

export async function loadLocalState<T>(): Promise<T | null> {
  if (!("indexedDB" in window)) return readFallback<T>().state;
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STATE_STORE, "readonly");
    const record = await requestValue(transaction.objectStore(STATE_STORE).get("current") as IDBRequest<StoredState<T> | undefined>);
    return record?.value ?? null;
  } finally {
    database.close();
  }
}

/** Saves non-financial UI state; it never manufactures or requeues an outbox item. */
export async function persistLocalState<T extends DurableState>(state: T): Promise<void> {
  if (!("indexedDB" in window)) {
    const fallback = readFallback<T>();
    writeFallback({ ...fallback, state });
    return;
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STATE_STORE, "readwrite", { durability: "strict" });
    transaction.objectStore(STATE_STORE).put({ key: "current", value: state, updatedAt: new Date().toISOString() } satisfies StoredState<T>);
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

/** Commits the visible activity and its stable command in one durable transaction. */
export async function enqueueLocalChange<T extends DurableState>(state: T, item: OutboxItem): Promise<void> {
  if (!("indexedDB" in window)) {
    const fallback = readFallback<T>();
    const outbox = [...fallback.outbox.filter((candidate) => candidate.id !== item.id), item];
    writeFallback({ state, outbox });
    return;
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction([STATE_STORE, OUTBOX_STORE], "readwrite", { durability: "strict" });
    transaction.objectStore(STATE_STORE).put({ key: "current", value: state, updatedAt: new Date().toISOString() } satisfies StoredState<T>);
    transaction.objectStore(OUTBOX_STORE).put(item);
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

function orderedOutbox(items: OutboxItem[]): OutboxItem[] {
  return items.slice().sort((left, right) => left.queuedAt.localeCompare(right.queuedAt) || left.id.localeCompare(right.id));
}

export async function listOutbox(spaceId?: string): Promise<OutboxItem[]> {
  if (!("indexedDB" in window)) {
    const items = readFallback<DurableState>().outbox;
    return orderedOutbox(items.filter((item) => !spaceId || item.spaceId === spaceId));
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction(OUTBOX_STORE, "readonly");
    const store = transaction.objectStore(OUTBOX_STORE);
    const request = spaceId ? store.index("spaceId").getAll(spaceId) : store.getAll();
    return orderedOutbox(await requestValue(request) as OutboxItem[]);
  } finally {
    database.close();
  }
}

function confirmedState<T extends DurableState>(state: T, item: FinancialOutboxItem, ack: SyncAck): T {
  return {
    ...state,
    activities: state.activities.map((activity) => activity.receipt === item.id ? {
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

/** Revalidates and atomically records confirmation before removing the durable command. */
export async function acknowledgeOutboxItem<T extends DurableState>(item: FinancialOutboxItem, ack: SyncAck): Promise<void> {
  validateAck(item, ack);
  if (!("indexedDB" in window)) {
    const fallback = readFallback<T>();
    if (!fallback.state || !fallback.outbox.some((candidate) => candidate.id === item.id)) throw new Error("El registro ya no está en la cola local");
    writeFallback({
      state: confirmedState(fallback.state, item, ack),
      outbox: fallback.outbox.filter((candidate) => candidate.id !== item.id),
    });
    return;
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
    if (!stored || !queued || queued.kind === "agent_control") {
      transaction.abort();
      throw new Error("El registro ya no está en la cola local");
    }
    validateAck(queued, ack);
    stateStore.put({ key: "current", value: confirmedState(stored.value, item, ack), updatedAt: new Date().toISOString() } satisfies StoredState<T>);
    outboxStore.delete(item.id);
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

export async function acknowledgeDeniedOutboxItem<T extends DurableState>(item: FinancialOutboxItem, receipt: DenialReceipt): Promise<void> {
  validateDenialReceipt(item, receipt);
  const update = (state: T): T => ({
    ...state,
    activities: state.activities.map((activity) => activity.receipt === item.id
      ? { ...activity, syncStatus: "denied" as const, syncError: receipt.message, denialReceipt: receipt }
      : activity),
  });
  if (!("indexedDB" in window)) {
    const fallback = readFallback<T>();
    if (!fallback.state || !fallback.outbox.some((candidate) => candidate.id === item.id)) throw new Error("El registro ya no está en la cola local");
    writeFallback({ state: update(fallback.state), outbox: fallback.outbox.filter((candidate) => candidate.id !== item.id) });
    return;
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
    if (!stored || !queued || queued.kind === "agent_control") {
      transaction.abort();
      throw new Error("El registro ya no está en la cola local");
    }
    validateDenialReceipt(queued, receipt);
    stateStore.put({ key: "current", value: update(stored.value), updatedAt: new Date().toISOString() } satisfies StoredState<T>);
    outboxStore.delete(item.id);
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

export async function acknowledgeAgentControl<T extends DurableAgentState>(item: AgentControlOutboxItem, ack: AgentControlAck): Promise<void> {
  validateControlAck(item, ack);
  const update = (state: T): T => ({
    ...state,
    agents: state.agents.map((agent) => agent.id === item.assignmentId && agent.spaceId === item.spaceId
      ? { ...agent, syncStatus: "confirmed" as const, syncError: undefined, remoteReceiptId: ack.receipt.id }
      : agent),
    agentChanges: state.agentChanges.map((change) => change.id === item.id
      ? { ...change, syncStatus: "confirmed" as const, syncError: undefined, remoteReceiptId: ack.receipt.id }
      : change),
  });
  if (!("indexedDB" in window)) {
    const fallback = readFallback<T>();
    if (!fallback.state || !fallback.outbox.some((candidate) => candidate.id === item.id)) throw new Error("El cambio de control ya no está en la cola local");
    writeFallback({ state: update(fallback.state), outbox: fallback.outbox.filter((candidate) => candidate.id !== item.id) });
    return;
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
    if (!stored || !queued || queued.kind !== "agent_control") {
      transaction.abort();
      throw new Error("El cambio de control ya no está en la cola local");
    }
    validateControlAck(queued, ack);
    stateStore.put({ key: "current", value: update(stored.value), updatedAt: new Date().toISOString() } satisfies StoredState<T>);
    outboxStore.delete(item.id);
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

export async function markAgentControlError<T extends DurableAgentState>(item: AgentControlOutboxItem, message: string): Promise<void> {
  const update = (state: T): T => ({
    ...state,
    agents: state.agents.map((agent) => agent.id === item.assignmentId && agent.spaceId === item.spaceId ? { ...agent, syncStatus: "error" as const, syncError: message } : agent),
    agentChanges: state.agentChanges.map((change) => change.id === item.id ? { ...change, syncStatus: "error" as const, syncError: message } : change),
  });
  if (!("indexedDB" in window)) {
    const fallback = readFallback<T>();
    if (fallback.state) writeFallback({ ...fallback, state: update(fallback.state) });
    return;
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STATE_STORE, "readwrite", { durability: "strict" });
    const store = transaction.objectStore(STATE_STORE);
    const stored = await requestValue(store.get("current") as IDBRequest<StoredState<T> | undefined>);
    if (stored) store.put({ key: "current", value: update(stored.value), updatedAt: new Date().toISOString() } satisfies StoredState<T>);
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

export async function markOutboxError<T extends DurableState>(item: FinancialOutboxItem, message: string): Promise<void> {
  const update = (state: T): T => ({
    ...state,
    activities: state.activities.map((activity) => activity.receipt === item.id ? { ...activity, syncStatus: "error" as const, syncError: message } : activity),
  });
  if (!("indexedDB" in window)) {
    const fallback = readFallback<T>();
    if (fallback.state) writeFallback({ ...fallback, state: update(fallback.state) });
    return;
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STATE_STORE, "readwrite", { durability: "strict" });
    const store = transaction.objectStore(STATE_STORE);
    const stored = await requestValue(store.get("current") as IDBRequest<StoredState<T> | undefined>);
    if (stored) store.put({ key: "current", value: update(stored.value), updatedAt: new Date().toISOString() } satisfies StoredState<T>);
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}
