import type { OutboxItem } from "./sync-contract.ts";

export const LOCAL_DATABASE_NAME = "rutbusiness-local-v1";
export const LOCAL_DATABASE_VERSION = 3;
export const LOCAL_STATE_STORE = "state";
export const LOCAL_OUTBOX_STORE = "outbox";
export const LOCAL_META_STORE = "meta";
export const LOCAL_SCHEMA_RECORD_KEY = "local-schema";
export const LOCAL_MIGRATION_JOURNAL_KEY = "schema-migration:2:3";
const LEGACY_MIGRATION_JOURNAL_KEY = "schema-migration:1:2";
const MIGRATION_AUTHORITY_KEY = "schema-migration:authority";
const ORDINAL_KEY = "enqueue-ordinal";
const MIGRATION_OWNER = "rutbusiness.browser-local-migration-owner.v1";
const DEFAULT_SEED = 23_003;
const AUTHORITY_LEASE_MS = 8_000;
export const LOCAL_FALLBACK_KEY = "rutbusiness.local.v2";
export const LOCAL_FALLBACK_LOCK = "rutbusiness.local.v2.lock";
export const LOCAL_FALLBACK_JOURNAL_KEY = "rutbusiness.local.v2.migration-journal";

export type LocalMigrationState = "not-started" | "retryable" | "committed";
export type LocalLogicalCounts = {
  state_records: number;
  activities: number;
  confirmed_activities: number;
  agents: number;
  agent_changes: number;
  memory_threads: number;
  messages: number;
  outbox: number;
  scheduler_records: number;
  backup_metadata_records: number;
};
export type LocalLogicalSummary = { digest: string; counts: LocalLogicalCounts };
export type LocalMigrationJournal = {
  key: typeof LOCAL_MIGRATION_JOURNAL_KEY;
  owner: typeof MIGRATION_OWNER;
  from_version: 2;
  to_version: 3;
  state: "prepared" | "committed";
  seed: number;
  before: LocalLogicalSummary;
  after: LocalLogicalSummary | null;
};
export type LocalMigrationStatus = {
  databaseVersion: number;
  state: LocalMigrationState;
  journal: LocalMigrationJournal | null;
};
export type LocalMigrationBoundary =
  | "after_preflight"
  | "after_checkpoint"
  | "during_transform"
  | "before_commit"
  | "after_commit";
export type LocalMigrationOptions = {
  seed?: number;
  fault?: LocalMigrationBoundary | "quota";
  blockedTimeoutMs?: number;
  now?: () => number;
};

export class LocalUpgradeError extends Error {
  readonly code: "blocked" | "corrupt" | "downgrade" | "interrupted";
  readonly seed: number;
  readonly fromVersion: number;
  readonly toVersion: number;

  constructor(
    message: string,
    code: "blocked" | "corrupt" | "downgrade" | "interrupted",
    seed: number,
    fromVersion: number,
    toVersion: number,
  ) {
    super(`${message} (seed=${seed}, versión=${fromVersion}→${toVersion})`);
    this.name = "LocalUpgradeError";
    this.code = code;
    this.seed = seed;
    this.fromVersion = fromVersion;
    this.toVersion = toVersion;
  }
}

type StoredState = { key: "current"; value: unknown; updatedAt?: string };
type MetaRecord = { key: string; [field: string]: unknown };
type RawSnapshot = { states: StoredState[]; outbox: OutboxItem[]; meta: MetaRecord[] };
type Projection = { state: StoredState | null; outbox: OutboxItem[]; meta: MetaRecord[]; nextOrdinal: number; summary: LocalLogicalSummary };

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Falló una lectura durante la migración local"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Falló el checkpoint de migración local"));
    transaction.onabort = () => reject(transaction.error ?? new Error("Se canceló el checkpoint de migración local"));
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalValue(value: unknown): unknown {
  if (typeof value === "string") return value.normalize("NFC");
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (isRecord(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key.normalize("NFC"), canonicalValue(value[key])]));
  }
  return value;
}

export function canonicalLocalStringify(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

/** Small synchronous SHA-256 so a versionchange transaction cannot go inactive. */
export function sha256Local(value: unknown): string {
  const bytes = new TextEncoder().encode(canonicalLocalStringify(value));
  const rotate = (word: number, bits: number) => (word >>> bits) | (word << (32 - bits));
  const primes: number[] = [];
  for (let candidate = 2; primes.length < 64; candidate += 1) {
    if (primes.every((prime) => candidate % prime !== 0)) primes.push(candidate);
  }
  const initial = primes.slice(0, 8).map((prime) => (Math.sqrt(prime) * 0x1_0000_0000) | 0);
  const constants = primes.map((prime) => (Math.cbrt(prime) * 0x1_0000_0000) | 0);
  const bitLength = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x1_0000_0000));
  view.setUint32(paddedLength - 4, bitLength >>> 0);
  const hash = initial.slice();
  const words = new Int32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) words[index] = view.getInt32(offset + (index * 4));
    for (let index = 16; index < 64; index += 1) {
      const left = words[index - 15];
      const right = words[index - 2];
      const sigma0 = rotate(left, 7) ^ rotate(left, 18) ^ (left >>> 3);
      const sigma1 = rotate(right, 17) ^ rotate(right, 19) ^ (right >>> 10);
      words[index] = (words[index - 16] + sigma0 + words[index - 7] + sigma1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (let index = 0; index < 64; index += 1) {
      const sum1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25);
      const choice = (e & f) ^ (~e & g);
      const temporary1 = (h + sum1 + choice + constants[index] + words[index]) | 0;
      const sum0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temporary2 = (sum0 + majority) | 0;
      h = g; g = f; f = e; e = (d + temporary1) | 0; d = c; c = b; b = a; a = (temporary1 + temporary2) | 0;
    }
    hash[0] = (hash[0] + a) | 0; hash[1] = (hash[1] + b) | 0;
    hash[2] = (hash[2] + c) | 0; hash[3] = (hash[3] + d) | 0;
    hash[4] = (hash[4] + e) | 0; hash[5] = (hash[5] + f) | 0;
    hash[6] = (hash[6] + g) | 0; hash[7] = (hash[7] + h) | 0;
  }
  return hash.map((word) => (word >>> 0).toString(16).padStart(8, "0")).join("");
}

function failContract(message: string): never {
  throw new Error(`El estado local anterior no cumple su contrato: ${message}`);
}

function validateSyncState(value: unknown, label: string): void {
  if (value !== "queued" && value !== "confirmed" && value !== "error" && value !== "denied") failContract(`${label} tiene estado desconocido`);
}

function validateState(state: unknown): void {
  if (!isRecord(state) || !Array.isArray(state.activities)) failContract("state.current no contiene activities");
  const receipts = new Set<string>();
  const sequencesBySpace = new Map<string, number>();
  for (const [index, value] of state.activities.entries()) {
    if (!isRecord(value) || typeof value.receipt !== "string" || !value.receipt || typeof value.spaceId !== "string") failContract(`activities[${index}] perdió scope o idempotencia`);
    if (receipts.has(value.receipt)) failContract("activities contiene idempotencia duplicada");
    receipts.add(value.receipt);
    validateSyncState(value.syncStatus, `activities[${index}]`);
    if ("amountClp" in value && (!Number.isSafeInteger(value.amountClp) || Number(value.amountClp) <= 0)) failContract(`activities[${index}].amountClp no es dinero entero seguro`);
    if ("kind" in value) {
      if (value.kind !== "sale" && value.kind !== "credit" && value.kind !== "payment" && value.kind !== "expense") failContract(`activities[${index}].kind no es conocido`);
      const payment = value.paymentMethod;
      if ((value.kind === "credit" && payment !== null) || (value.kind !== "credit" && payment !== "efectivo" && payment !== "transferencia" && payment !== "otro")) failContract(`activities[${index}] cambió el binding tipo/medio de pago`);
    }
    if (value.syncStatus === "confirmed") {
      if (!isRecord(value.remoteEvent) || !isRecord(value.remoteReceipt)) failContract(`activities[${index}] perdió evento/recibo confirmado`);
      if (value.remoteEvent.command_key !== value.receipt || value.remoteReceipt.command_key !== value.receipt
        || value.remoteEvent.space_id !== value.spaceId || value.remoteReceipt.space_id !== value.spaceId
        || value.remoteEvent.agent_assignment_id !== value.agentAssignmentId || value.remoteReceipt.agent_assignment_id !== value.agentAssignmentId
        || value.remoteEvent.kind !== value.kind || value.remoteReceipt.kind !== value.kind
        || value.remoteEvent.amount !== value.amountClp || value.remoteReceipt.amount !== value.amountClp
        || value.remoteEvent.description !== value.description
        || value.remoteEvent.person !== (value.person || null)
        || value.remoteEvent.payment_method !== value.paymentMethod || value.remoteReceipt.payment_method !== value.paymentMethod
        || value.remoteReceipt.ledger_event_id !== value.remoteEvent.id) {
        failContract(`activities[${index}] contradice su ACK económico`);
      }
      if (!Number.isSafeInteger(value.remoteEvent.sequence) || Number(value.remoteEvent.sequence) <= (sequencesBySpace.get(value.spaceId) ?? 0)) {
        failContract(`activities[${index}] tiene secuencia ACK regresiva`);
      }
      sequencesBySpace.set(value.spaceId, Number(value.remoteEvent.sequence));
    }
    if (value.syncStatus === "denied") {
      if (!isRecord(value.denialReceipt)
        || value.denialReceipt.command_key !== value.receipt || value.denialReceipt.space_id !== value.spaceId
        || value.denialReceipt.agent_assignment_id !== value.agentAssignmentId || value.denialReceipt.kind !== value.kind
        || value.denialReceipt.amount !== value.amountClp || value.denialReceipt.payment_method !== value.paymentMethod
        || value.syncError !== value.denialReceipt.message) failContract(`activities[${index}] perdió o contradice su recibo de rechazo`);
    }
  }
  if ("agents" in state) {
    if (!Array.isArray(state.agents)) failContract("agents no es una lista");
    const assignments = new Set<string>();
    for (const [index, agent] of state.agents.entries()) {
      if (!isRecord(agent) || typeof agent.id !== "string" || typeof agent.spaceId !== "string") failContract(`agents[${index}] perdió su asignación`);
      const scope = `${agent.spaceId}:${agent.id}`;
      if (assignments.has(scope)) failContract("agents contiene asignaciones duplicadas");
      assignments.add(scope);
      validateSyncState(agent.syncStatus, `agents[${index}]`);
      if ("maxCommandClp" in agent && (!Number.isSafeInteger(agent.maxCommandClp) || Number(agent.maxCommandClp) <= 0)) failContract(`agents[${index}] perdió su presupuesto CLP`);
      if ("maxCommands" in agent && (!Number.isSafeInteger(agent.maxCommands) || Number(agent.maxCommands) <= 0)) failContract(`agents[${index}] perdió su presupuesto de comandos`);
      if ("capabilities" in agent && (!Array.isArray(agent.capabilities) || new Set(agent.capabilities).size !== agent.capabilities.length
        || agent.capabilities.some((capability) => capability !== "record_sales" && capability !== "record_credit" && capability !== "record_payments" && capability !== "record_expenses"))) failContract(`agents[${index}] tiene grants inválidos`);
    }
  }
  if ("agentChanges" in state) {
    if (!Array.isArray(state.agentChanges)) failContract("agentChanges no es una lista");
    const changes = new Set<string>();
    for (const [index, change] of state.agentChanges.entries()) {
      if (!isRecord(change) || typeof change.id !== "string" || typeof change.spaceId !== "string" || typeof change.assignmentId !== "string") failContract(`agentChanges[${index}] perdió scope`);
      if (changes.has(change.id)) failContract("agentChanges contiene idempotencia duplicada");
      changes.add(change.id);
      validateSyncState(change.syncStatus, `agentChanges[${index}]`);
      if (change.syncStatus === "confirmed" && typeof change.remoteReceiptId !== "string") failContract(`agentChanges[${index}] perdió su ACK`);
    }
  }
  if ("messages" in state) {
    if (!isRecord(state.messages)) failContract("messages no es un mapa de memoria");
    const ids = new Set<string>();
    for (const [scope, messages] of Object.entries(state.messages)) {
      if (!scope.includes(":") || !Array.isArray(messages)) failContract(`memory ${scope} no está namespaced`);
      for (const message of messages) {
        if (!isRecord(message) || typeof message.id !== "string" || (message.from !== "person" && message.from !== "agent") || typeof message.body !== "string") failContract(`memory ${scope} contiene un mensaje inválido`);
        if (ids.has(message.id)) failContract("memory contiene IDs duplicados");
        ids.add(message.id);
      }
    }
  }
}

function validateOutbox(items: OutboxItem[], state: unknown): void {
  const ids = new Set<string>();
  const ordinals = new Set<number>();
  const pendingActivities = isRecord(state) && Array.isArray(state.activities)
    ? new Map(state.activities.filter((value): value is Record<string, unknown> => isRecord(value) && (value.syncStatus === "queued" || value.syncStatus === "error")).map((value) => [value.receipt, value]))
    : new Map<unknown, Record<string, unknown>>();
  const pendingChanges = isRecord(state) && Array.isArray(state.agentChanges)
    ? new Map(state.agentChanges.filter((value): value is Record<string, unknown> => isRecord(value) && (value.syncStatus === "queued" || value.syncStatus === "error")).map((value) => [value.id, value]))
    : new Map<unknown, Record<string, unknown>>();
  const agents = isRecord(state) && Array.isArray(state.agents)
    ? state.agents.filter((value): value is Record<string, unknown> => isRecord(value))
    : [];
  for (const [index, item] of items.entries()) {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.spaceId !== "string" || typeof item.queuedAt !== "string" || !isRecord(item.command)) failContract(`outbox[${index}] no es un comando durable`);
    if (ids.has(item.id)) failContract("outbox contiene idempotencia duplicada");
    ids.add(item.id);
    if (item.command.idempotency_key !== item.id) failContract(`outbox[${index}] cambió su clave idempotente`);
    if (Number.isSafeInteger(item.enqueueOrdinal)) {
      if (Number(item.enqueueOrdinal) <= 0 || ordinals.has(Number(item.enqueueOrdinal))) failContract("outbox contiene FIFO duplicado o inválido");
      ordinals.add(Number(item.enqueueOrdinal));
    }
    if (item.kind === "agent_control") {
      const change = pendingChanges.get(item.id);
      const agent = agents.find((candidate) => candidate.id === item.assignmentId && candidate.spaceId === item.spaceId);
      if (item.command.space_id !== item.spaceId || item.command.agent_assignment_id !== item.assignmentId
        || !change || change.assignmentId !== item.assignmentId || change.spaceId !== item.spaceId
        || !agent || agent.pendingChangeId !== item.id
        || item.command.display_name !== agent.name
        || canonicalLocalStringify(item.command.capabilities) !== canonicalLocalStringify(agent.capabilities)
        || !Number.isSafeInteger(item.command.budget?.max_command_clp) || Number(item.command.budget.max_command_clp) <= 0
        || !Number.isSafeInteger(item.command.budget?.max_commands) || Number(item.command.budget.max_commands) <= 0
        || item.command.budget.max_command_clp !== agent.maxCommandClp || item.command.budget.max_commands !== agent.maxCommands) {
        failContract(`outbox[${index}] cambió control, asignación, grants o presupuesto`);
      }
    } else {
      const proposal = item.command.proposal;
      if (!isRecord(proposal) || proposal.space_id !== item.spaceId || (item.assignmentId && proposal.agent_assignment_id !== item.assignmentId)
        || !Number.isSafeInteger(proposal.amount) || Number(proposal.amount) <= 0) failContract(`outbox[${index}] perdió su propuesta económica`);
      const payment = proposal.payment_method;
      if ((proposal.kind === "credit" && payment !== null) || (proposal.kind !== "credit" && payment !== "efectivo" && payment !== "transferencia" && payment !== "otro")) failContract(`outbox[${index}] cambió tipo/medio de pago`);
      const activity = pendingActivities.get(item.id);
      if (!activity) failContract(`outbox[${index}] no conserva su revisión visible pendiente`);
      if ("kind" in activity && (proposal.id !== activity.id || proposal.space_id !== activity.spaceId
        || proposal.agent_assignment_id !== activity.agentAssignmentId || proposal.kind !== activity.kind
        || proposal.description !== activity.description || proposal.amount !== activity.amountClp
        || proposal.person !== (activity.person || null) || proposal.payment_method !== activity.paymentMethod)) {
        failContract(`outbox[${index}] contradice los campos económicos revisados`);
      }
    }
  }
}

function migrationMeta(record: MetaRecord): boolean {
  return record.key.startsWith("schema-migration:") || record.key === LOCAL_SCHEMA_RECORD_KEY;
}

function validateMeta(records: MetaRecord[]): void {
  const keys = new Set<string>();
  for (const record of records) {
    if (!isRecord(record) || typeof record.key !== "string" || keys.has(record.key)) failContract("meta contiene una clave inválida o duplicada");
    keys.add(record.key);
    if (record.key === ORDINAL_KEY && (!Number.isSafeInteger(record.value) || Number(record.value) < 0)) failContract("meta perdió el ordinal monotónico");
    if (record.key.startsWith("drain:") && (typeof record.profileId !== "string" || !Number.isSafeInteger(record.fence) || typeof record.pending !== "boolean")) failContract("meta perdió el estado durable del scheduler");
    if (!migrationMeta(record) && record.key !== ORDINAL_KEY && !record.key.startsWith("drain:")
      && !record.key.startsWith("backup:") && !record.key.startsWith("synthetic-demo:")) failContract(`meta contiene la clave desconocida ${record.key}`);
  }
}

function countsFor(state: StoredState | null, outbox: OutboxItem[], meta: MetaRecord[]): LocalLogicalCounts {
  const value = isRecord(state?.value) ? state.value : {};
  const messages = isRecord(value.messages) ? value.messages : {};
  const activities = Array.isArray(value.activities) ? value.activities : [];
  return {
    state_records: state ? 1 : 0,
    activities: activities.length,
    confirmed_activities: activities.filter((entry) => isRecord(entry) && entry.syncStatus === "confirmed").length,
    agents: Array.isArray(value.agents) ? value.agents.length : 0,
    agent_changes: Array.isArray(value.agentChanges) ? value.agentChanges.length : 0,
    memory_threads: Object.keys(messages).length,
    messages: Object.values(messages).reduce<number>((total, entries) => total + (Array.isArray(entries) ? entries.length : 0), 0),
    outbox: outbox.length,
    scheduler_records: meta.filter((record) => record.key.startsWith("drain:")).length,
    backup_metadata_records: meta.filter((record) => record.key.startsWith("backup:")).length,
  };
}

function projectSnapshot(raw: RawSnapshot): Projection {
  if (raw.states.length > 1 || raw.states.some((record) => record.key !== "current")) failContract("state contiene registros desconocidos");
  const state = raw.states[0] ?? null;
  if (state) validateState(state.value);
  validateOutbox(raw.outbox, state?.value);
  validateMeta(raw.meta);
  let nextOrdinal = Math.max(0, ...raw.outbox.map((item) => Number.isSafeInteger(item.enqueueOrdinal) ? Number(item.enqueueOrdinal) : 0));
  const outbox = raw.outbox.map((item) => ({ ...item }));
  for (const item of outbox.filter((candidate) => !Number.isSafeInteger(candidate.enqueueOrdinal)).sort((left, right) => left.queuedAt.localeCompare(right.queuedAt))) {
    nextOrdinal += 1;
    item.enqueueOrdinal = nextOrdinal;
  }
  const counter = raw.meta.find((record) => record.key === ORDINAL_KEY);
  nextOrdinal = Math.max(nextOrdinal, Number(counter?.value ?? 0));
  const meta = raw.meta.filter((record) => !migrationMeta(record) && record.key !== MIGRATION_AUTHORITY_KEY && record.key !== ORDINAL_KEY);
  if (nextOrdinal > 0) meta.push({ key: ORDINAL_KEY, value: nextOrdinal });
  meta.sort((left, right) => left.key.localeCompare(right.key));
  const orderedOutbox = outbox.slice().sort((left, right) => Number(left.enqueueOrdinal) - Number(right.enqueueOrdinal));
  const counts = countsFor(state, orderedOutbox, meta);
  const logical = { state, outbox: orderedOutbox, meta };
  return { state, outbox: orderedOutbox, meta, nextOrdinal, summary: { digest: sha256Local(logical), counts } };
}

async function readRaw(database: IDBDatabase, mode: IDBTransactionMode = "readonly"): Promise<{ raw: RawSnapshot; transaction: IDBTransaction }> {
  const stores = [LOCAL_STATE_STORE, LOCAL_OUTBOX_STORE, LOCAL_META_STORE];
  const transaction = database.transaction(stores, mode, mode === "readwrite" ? { durability: "strict" } : undefined);
  const [states, outbox, meta] = await Promise.all([
    requestValue(transaction.objectStore(LOCAL_STATE_STORE).getAll() as IDBRequest<StoredState[]>),
    requestValue(transaction.objectStore(LOCAL_OUTBOX_STORE).getAll() as IDBRequest<OutboxItem[]>),
    requestValue(transaction.objectStore(LOCAL_META_STORE).getAll() as IDBRequest<MetaRecord[]>),
  ]);
  return { raw: { states, outbox, meta }, transaction };
}

function openProbe(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(LOCAL_DATABASE_NAME);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(LOCAL_STATE_STORE)) database.createObjectStore(LOCAL_STATE_STORE, { keyPath: "key" });
      if (!database.objectStoreNames.contains(LOCAL_OUTBOX_STORE)) database.createObjectStore(LOCAL_OUTBOX_STORE, { keyPath: "id" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("No se pudo inspeccionar IndexedDB"));
  });
}

function bootstrapVersionTwo(seed: number, blockedTimeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let blockedTimer: ReturnType<typeof setTimeout> | null = null;
    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      if (blockedTimer) clearTimeout(blockedTimer);
      reject(error);
    };
    const request = indexedDB.open(LOCAL_DATABASE_NAME, 2);
    request.onblocked = () => {
      if (blockedTimer) return;
      blockedTimer = setTimeout(() => finishReject(new LocalUpgradeError(
        "Cierra las otras pestañas de RutBusiness para iniciar la actualización local; el esquema v1 sigue intacto",
        "blocked", seed, 1, 2,
      )), blockedTimeoutMs);
    };
    request.onupgradeneeded = () => {
      const database = request.result;
      const transaction = request.transaction;
      if (!transaction) return;
      try {
        const outboxStore = transaction.objectStore(LOCAL_OUTBOX_STORE);
        if (!outboxStore.indexNames.contains("spaceId")) outboxStore.createIndex("spaceId", "spaceId", { unique: false });
        const metaStore = database.objectStoreNames.contains(LOCAL_META_STORE)
          ? transaction.objectStore(LOCAL_META_STORE)
          : database.createObjectStore(LOCAL_META_STORE, { keyPath: "key" });
        const stateRequest = transaction.objectStore(LOCAL_STATE_STORE).getAll() as IDBRequest<StoredState[]>;
        const outboxRequest = outboxStore.getAll() as IDBRequest<OutboxItem[]>;
        let states: StoredState[] | null = null;
        let outbox: OutboxItem[] | null = null;
        const finish = () => {
          if (!states || !outbox) return;
          try {
            const projection = projectSnapshot({ states, outbox, meta: [] });
            for (const item of projection.outbox) outboxStore.put(item);
            if (projection.nextOrdinal > 0) metaStore.put({ key: ORDINAL_KEY, value: projection.nextOrdinal });
            metaStore.put({
              key: LEGACY_MIGRATION_JOURNAL_KEY, owner: MIGRATION_OWNER, from_version: 1, to_version: 2,
              state: "committed", seed, before: projection.summary, after: projection.summary,
            });
          } catch (error) {
            try { transaction.abort(); } catch { /* already aborted */ }
            finishReject(error);
          }
        };
        stateRequest.onsuccess = () => { states = stateRequest.result; finish(); };
        outboxRequest.onsuccess = () => { outbox = outboxRequest.result; finish(); };
        stateRequest.onerror = outboxRequest.onerror = () => transaction.abort();
      } catch (error) {
        try { transaction.abort(); } catch { /* already aborted */ }
        finishReject(error);
      }
    };
    request.onsuccess = () => {
      request.result.close();
      if (settled) return;
      settled = true;
      if (blockedTimer) clearTimeout(blockedTimer);
      resolve();
    };
    request.onerror = () => finishReject(request.error ?? new Error("No se pudo completar la migración local 1→2"));
  });
}

async function prepareVersionThree(database: IDBDatabase, options: Required<Pick<LocalMigrationOptions, "seed" | "now">> & LocalMigrationOptions): Promise<LocalMigrationJournal> {
  const { raw, transaction } = await readRaw(database, "readwrite");
  const projection = projectSnapshot(raw);
  if (options.fault === "after_preflight") {
    transaction.abort();
    await transactionDone(transaction).catch(() => undefined);
    throw new Error("Interrupción inyectada después del preflight");
  }
  const meta = transaction.objectStore(LOCAL_META_STORE);
  const authority = raw.meta.find((record) => record.key === MIGRATION_AUTHORITY_KEY);
  const now = options.now();
  if (authority && authority.ownerId !== String(options.seed) && Number(authority.expiresAt) > now) {
    transaction.abort();
    await transactionDone(transaction).catch(() => undefined);
    throw new LocalUpgradeError("Otra pestaña está preparando la actualización local; espera o ciérrala", "blocked", options.seed, 2, 3);
  }
  meta.put({ key: MIGRATION_AUTHORITY_KEY, ownerId: String(options.seed), fence: Number(authority?.fence ?? 0) + 1, expiresAt: now + AUTHORITY_LEASE_MS });
  const journal: LocalMigrationJournal = {
    key: LOCAL_MIGRATION_JOURNAL_KEY, owner: MIGRATION_OWNER, from_version: 2, to_version: 3,
    state: "prepared", seed: options.seed, before: projection.summary, after: null,
  };
  meta.put(journal);
  await transactionDone(transaction);
  if (options.fault === "after_checkpoint") throw new Error("Interrupción inyectada después del checkpoint durable");
  return journal;
}

function upgradeVersionThree(journal: LocalMigrationJournal, options: Required<Pick<LocalMigrationOptions, "seed" | "blockedTimeoutMs">> & LocalMigrationOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let blockedTimer: ReturnType<typeof setTimeout> | null = null;
    const request = indexedDB.open(LOCAL_DATABASE_NAME, LOCAL_DATABASE_VERSION);
    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      if (blockedTimer) clearTimeout(blockedTimer);
      reject(error);
    };
    request.onblocked = () => {
      if (blockedTimer) return;
      blockedTimer = setTimeout(() => finishReject(new LocalUpgradeError(
        "Cierra las otras pestañas de RutBusiness para terminar la actualización. Tus datos y la cola local siguen intactos",
        "blocked", options.seed, 2, 3,
      )), options.blockedTimeoutMs);
    };
    request.onupgradeneeded = () => {
      const transaction = request.transaction;
      if (!transaction) return;
      const stateRequest = transaction.objectStore(LOCAL_STATE_STORE).getAll() as IDBRequest<StoredState[]>;
      const outboxStore = transaction.objectStore(LOCAL_OUTBOX_STORE);
      const outboxRequest = outboxStore.getAll() as IDBRequest<OutboxItem[]>;
      const metaStore = transaction.objectStore(LOCAL_META_STORE);
      const metaRequest = metaStore.getAll() as IDBRequest<MetaRecord[]>;
      let states: StoredState[] | null = null;
      let outbox: OutboxItem[] | null = null;
      let meta: MetaRecord[] | null = null;
      const transform = () => {
        if (!states || !outbox || !meta) return;
        try {
          const projection = projectSnapshot({ states, outbox, meta });
          if (canonicalLocalStringify(projection.summary) !== canonicalLocalStringify(journal.before)) {
            throw new Error("El estado cambió después del checkpoint; se requiere un preflight nuevo");
          }
          if (options.fault === "during_transform") throw new Error("Interrupción inyectada durante la transformación");
          for (const item of projection.outbox) outboxStore.put(item);
          if (projection.nextOrdinal > 0) metaStore.put({ key: ORDINAL_KEY, value: projection.nextOrdinal });
          metaStore.put({ key: LOCAL_SCHEMA_RECORD_KEY, owner: MIGRATION_OWNER, version: LOCAL_DATABASE_VERSION, logical_digest: projection.summary.digest, counts: projection.summary.counts });
          metaStore.put({ ...journal, state: "committed", after: projection.summary } satisfies LocalMigrationJournal);
          metaStore.delete(MIGRATION_AUTHORITY_KEY);
          if (options.fault === "quota") throw new DOMException("Cuota inyectada", "QuotaExceededError");
          if (options.fault === "before_commit") throw new Error("Interrupción inyectada antes del commit");
        } catch (error) {
          try { transaction.abort(); } catch { /* already aborted */ }
          finishReject(error);
        }
      };
      stateRequest.onsuccess = () => { states = stateRequest.result; transform(); };
      outboxRequest.onsuccess = () => { outbox = outboxRequest.result; transform(); };
      metaRequest.onsuccess = () => { meta = metaRequest.result; transform(); };
      stateRequest.onerror = outboxRequest.onerror = metaRequest.onerror = () => transaction.abort();
    };
    request.onsuccess = () => {
      request.result.close();
      if (settled) return;
      settled = true;
      if (blockedTimer) clearTimeout(blockedTimer);
      if (options.fault === "after_commit") reject(new Error("Interrupción inyectada después del commit"));
      else resolve();
    };
    request.onerror = () => finishReject(request.error ?? new Error("Falló el commit de migración local"));
  });
}

async function verifyCurrent(database: IDBDatabase, seed: number): Promise<void> {
  const transaction = database.transaction(LOCAL_META_STORE, "readonly");
  const [schema, journal] = await Promise.all([
    requestValue(transaction.objectStore(LOCAL_META_STORE).get(LOCAL_SCHEMA_RECORD_KEY) as IDBRequest<MetaRecord | undefined>),
    requestValue(transaction.objectStore(LOCAL_META_STORE).get(LOCAL_MIGRATION_JOURNAL_KEY) as IDBRequest<LocalMigrationJournal | undefined>),
  ]);
  if (schema?.version !== LOCAL_DATABASE_VERSION || journal?.state !== "committed" || !journal.after
    || journal.before.digest !== journal.after.digest || canonicalLocalStringify(journal.before.counts) !== canonicalLocalStringify(journal.after.counts)) {
    throw new LocalUpgradeError("La versión local nueva no tiene un journal comprometido y verificable; no se aceptarán escrituras", "corrupt", seed, 2, 3);
  }
}

/**
 * The sole browser-local schema owner. It performs v1→v2 bootstrap and v2→v3
 * in explicit order. v2→v3 uses prepared/committed checkpoints; IndexedDB
 * abort leaves v2 usable, while a response loss after commit is recognized on
 * reopen. No migration step uses the network.
 */
export async function ensureLocalStorageReady(options: LocalMigrationOptions = {}): Promise<IDBDatabase> {
  const seed = options.seed ?? DEFAULT_SEED;
  const resolved = { ...options, seed, blockedTimeoutMs: options.blockedTimeoutMs ?? 4_000, now: options.now ?? Date.now };
  let fromVersion = 0;
  try {
    let database = await openProbe();
    fromVersion = database.version;
    database.close();
    if (fromVersion > LOCAL_DATABASE_VERSION) {
      throw new LocalUpgradeError("Esta aplicación es anterior al esquema local del dispositivo. No se hará un downgrade ni una reescritura", "downgrade", seed, fromVersion, LOCAL_DATABASE_VERSION);
    }
    if (fromVersion < 2) await bootstrapVersionTwo(seed, resolved.blockedTimeoutMs);
    database = await openProbe();
    fromVersion = database.version;
    if (fromVersion === 2) {
      let journal: LocalMigrationJournal;
      try {
        journal = await prepareVersionThree(database, resolved);
      } finally {
        database.close();
      }
      await upgradeVersionThree(journal, resolved);
    } else {
      database.close();
    }
    const current = await openProbe();
    if (current.version !== LOCAL_DATABASE_VERSION) {
      current.close();
      throw new Error(`la migración terminó en la versión inesperada ${current.version}`);
    }
    try {
      await verifyCurrent(current, seed);
    } catch (error) {
      current.close();
      throw error;
    }
    current.onversionchange = () => current.close();
    return current;
  } catch (error) {
    if (error instanceof LocalUpgradeError) throw error;
    const message = error instanceof DOMException && error.name === "QuotaExceededError"
      ? "No hay cuota suficiente; se revirtió la transacción y el esquema anterior sigue utilizable"
      : error instanceof Error ? error.message : "interrupción local desconocida";
    throw new LocalUpgradeError(`No se completó la actualización local: ${message}`, error instanceof Error && /contrato/u.test(error.message) ? "corrupt" : "interrupted", seed, Math.max(1, fromVersion), LOCAL_DATABASE_VERSION);
  }
}

export function ensureFallbackStorageReady(seed = DEFAULT_SEED): LocalMigrationJournal {
  let parsed: unknown;
  const raw = localStorage.getItem(LOCAL_FALLBACK_KEY);
  try {
    parsed = raw ? JSON.parse(raw) : { state: null, outbox: [], nextEnqueueOrdinal: 0, coordinators: {} };
  } catch {
    throw new LocalUpgradeError("El envelope local anterior está corrupto; no se reescribió", "corrupt", seed, 2, 3);
  }
  if (!isRecord(parsed) || (parsed.state !== null && !isRecord(parsed.state)) || !Array.isArray(parsed.outbox)
    || !Number.isSafeInteger(parsed.nextEnqueueOrdinal) || Number(parsed.nextEnqueueOrdinal) < 0 || !isRecord(parsed.coordinators)) {
    throw new LocalUpgradeError("El envelope local anterior no cumple su contrato; no se reescribió", "corrupt", seed, 2, 3);
  }
  const meta: MetaRecord[] = [{ key: ORDINAL_KEY, value: Number(parsed.nextEnqueueOrdinal) }];
  for (const [key, coordinator] of Object.entries(parsed.coordinators)) {
    if (!isRecord(coordinator)) throw new LocalUpgradeError("El scheduler fallback está corrupto; no se reescribió", "corrupt", seed, 2, 3);
    meta.push({ ...coordinator, key });
  }
  let projection: Projection;
  try {
    projection = projectSnapshot({
      states: parsed.state === null ? [] : [{ key: "current", value: parsed.state }],
      outbox: parsed.outbox as OutboxItem[],
      meta,
    });
  } catch (error) {
    throw new LocalUpgradeError(error instanceof Error ? error.message : "El envelope fallback es inválido", "corrupt", seed, 2, 3);
  }
  let existing: Partial<LocalMigrationJournal> | null = null;
  try {
    existing = JSON.parse(localStorage.getItem(LOCAL_FALLBACK_JOURNAL_KEY) ?? "null") as Partial<LocalMigrationJournal> | null;
  } catch {
    throw new LocalUpgradeError("El journal fallback está corrupto; no se tocó el envelope", "corrupt", seed, 2, 3);
  }
  if (existing?.to_version && existing.to_version > LOCAL_DATABASE_VERSION) {
    throw new LocalUpgradeError("Esta aplicación es anterior al journal fallback; no se hará downgrade", "downgrade", seed, Number(existing.to_version), LOCAL_DATABASE_VERSION);
  }
  if (existing?.state === "committed") {
    if (existing.owner !== MIGRATION_OWNER || existing.to_version !== 3 || !existing.before || !existing.after
      || existing.before.digest !== existing.after.digest
      || canonicalLocalStringify(existing.before.counts) !== canonicalLocalStringify(existing.after.counts)) {
      throw new LocalUpgradeError("El journal fallback comprometido no es verificable; no se tocará el envelope", "corrupt", seed, 2, 3);
    }
    return existing as LocalMigrationJournal;
  }
  const prepared: LocalMigrationJournal = {
    key: LOCAL_MIGRATION_JOURNAL_KEY, owner: MIGRATION_OWNER, from_version: 2, to_version: 3,
    state: "prepared", seed, before: projection.summary, after: null,
  };
  try {
    localStorage.setItem(LOCAL_FALLBACK_JOURNAL_KEY, JSON.stringify(prepared));
    const committed = { ...prepared, state: "committed" as const, after: projection.summary };
    localStorage.setItem(LOCAL_FALLBACK_JOURNAL_KEY, JSON.stringify(committed));
    return committed;
  } catch (error) {
    throw new LocalUpgradeError(
      error instanceof DOMException && error.name === "QuotaExceededError"
        ? "No hay cuota para el journal fallback; el envelope económico anterior sigue intacto"
        : "No se pudo publicar el journal fallback; el envelope anterior sigue intacto",
      "interrupted", seed, 2, 3,
    );
  }
}

export async function inspectLocalMigrationStatus(): Promise<LocalMigrationStatus> {
  const database = await openProbe();
  try {
    if (database.version < 2) return { databaseVersion: database.version, state: "not-started", journal: null };
    const transaction = database.transaction(LOCAL_META_STORE, "readonly");
    const journal = await requestValue(transaction.objectStore(LOCAL_META_STORE).get(LOCAL_MIGRATION_JOURNAL_KEY) as IDBRequest<LocalMigrationJournal | undefined>);
    return {
      databaseVersion: database.version,
      state: database.version === LOCAL_DATABASE_VERSION && journal?.state === "committed" ? "committed" : journal?.state === "prepared" ? "retryable" : "not-started",
      journal: journal ?? null,
    };
  } finally {
    database.close();
  }
}
