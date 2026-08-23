import {
  isLocalRecoveryTargetEmpty,
  readLocalRecoverySnapshot,
  restoreLocalRecoverySnapshot,
} from "./local-store.ts";
import type { LocalRecoverySnapshot, LocalRestoreOptions } from "./local-store.ts";
import { validateAck, validateDenialReceipt } from "./sync-contract.ts";
import { beginLocalOperation } from "./local-operation.ts";
import type {
  Capability,
  DenialReceipt,
  IntentKind,
  OutboxItem,
  PaymentMethod,
  SyncAck,
} from "./sync-contract.ts";

export const LEGACY_LOCAL_BACKUP_VERSION = "rutbusiness.pwa-local-backup.v1";
export const LOCAL_BACKUP_VERSION = "rutbusiness.pwa-local-backup.v2";
export const LOCAL_BACKUP_CANONICALIZATION = "rutbusiness.canonical-json.nfc.v1";
export const LEGACY_LOCAL_STATE_SCHEMA_VERSION = "rutbusiness.pwa-local-state.v2";
export const LOCAL_STATE_SCHEMA_VERSION = "rutbusiness.pwa-local-state.v3";
export const LOCAL_BACKUP_COMPATIBILITY = Object.freeze({
  [LEGACY_LOCAL_BACKUP_VERSION]: LEGACY_LOCAL_STATE_SCHEMA_VERSION,
  [LOCAL_BACKUP_VERSION]: LOCAL_STATE_SCHEMA_VERSION,
});
type SupportedBackupVersion = keyof typeof LOCAL_BACKUP_COMPATIBILITY;
type SupportedStateSchemaVersion = typeof LOCAL_BACKUP_COMPATIBILITY[SupportedBackupVersion];
const MAX_BUNDLE_BYTES = 50 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const DECIMAL = /^(0|[1-9][0-9]*)$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const capabilities: Capability[] = ["record_credit", "record_expenses", "record_payments", "record_sales"];
const sectionNames = ["activities", "agents", "agent_changes", "memory", "outbox", "sequence"] as const;
type SectionName = typeof sectionNames[number];
type SyncState = "queued" | "confirmed" | "error" | "denied";

export type LocalSpace = { id: string; name: string; kind: "negocio" | "proyecto" };
export type BrowserActivity = {
  id: string;
  spaceId: string;
  agentAssignmentId: string;
  kind: IntentKind;
  description: string;
  amount: string;
  amountClp: number;
  person: string;
  paymentMethod: PaymentMethod | null;
  createdAt: string;
  receipt: string;
  syncStatus: SyncState;
  syncError?: string;
  remoteEventId?: string;
  remoteReceiptId?: string;
  remoteSequence?: number;
  remoteEvent?: SyncAck["accepted_event"];
  remoteReceipt?: SyncAck["receipt"];
  denialReceipt?: DenialReceipt;
};
export type BrowserMessage = { id: string; from: "person" | "agent"; body: string; authorName?: string };
export type BrowserAgent = {
  id: string;
  name: string;
  role: string;
  spaceId: string;
  capabilities: Capability[];
  maxCommandClp: number;
  maxCommands: number;
  syncStatus: SyncState;
  syncError?: string;
  remoteReceiptId?: string;
  pendingChangeId?: string;
};
export type BrowserAgentChange = {
  id: string;
  spaceId: string;
  assignmentId: string;
  syncStatus: SyncState;
  syncError?: string;
  remoteReceiptId?: string;
};
export type BrowserPersistedState = {
  activities: BrowserActivity[];
  messages: Record<string, BrowserMessage[]>;
  agents: BrowserAgent[];
  agentChanges: BrowserAgentChange[];
};

type BackupRemoteEvent = {
  id: string;
  sequence: string;
  agent_assignment_id: string;
  kind: IntentKind;
  amount_clp: string;
  description: string;
  person: string | null;
  payment_method: PaymentMethod | null;
  command_key: string;
};
type BackupRemoteReceipt = {
  id: string;
  command_key: string;
  agent_assignment_id: string;
  ledger_event_id: string;
  kind: IntentKind;
  amount_clp: string;
  payment_method: PaymentMethod | null;
};
type BackupDenial = {
  id: string;
  command_key: string;
  agent_assignment_id: string;
  reason: DenialReceipt["reason"];
  message: string;
  required_capability: Capability;
  kind: IntentKind;
  amount_clp: string;
  payment_method: PaymentMethod | null;
  max_command_clp: string | null;
  remaining_commands: string | null;
};
type BackupActivity = {
  local_order: string;
  id: string;
  agent_assignment_id: string;
  kind: IntentKind;
  description: string;
  amount_clp: string;
  person: string | null;
  payment_method: PaymentMethod | null;
  created_at: string;
  idempotency_key: string;
  sync_status: SyncState;
  sync_error: string | null;
  remote_event: BackupRemoteEvent | null;
  remote_receipt: BackupRemoteReceipt | null;
  denial_receipt: BackupDenial | null;
};
type BackupAgent = {
  local_order: string;
  id: string;
  name: string;
  role: string;
  capabilities: Capability[];
  max_command_clp: string;
  max_commands: string;
  sync_status: SyncState;
  sync_error: string | null;
  remote_receipt_id: string | null;
  pending_change_id: string | null;
};
type BackupAgentChange = {
  local_order: string;
  id: string;
  assignment_id: string;
  sync_status: SyncState;
  sync_error: string | null;
  remote_receipt_id: string | null;
};
type BackupMessage = {
  local_order: string;
  id: string;
  from: "person" | "agent";
  body: string;
  author_name: string | null;
};
type BackupMemory = Array<{ agent_assignment_id: string; messages: BackupMessage[] }>;
type BackupFinancialOutbox = {
  kind: "financial";
  idempotency_key: string;
  agent_assignment_id: string;
  queued_at: string;
  enqueue_ordinal: string;
  command: {
    confirmed_by: string;
    proposal: {
      id: string;
      kind: IntentKind;
      description: string;
      amount_clp: string;
      person: string | null;
      payment_method: PaymentMethod | null;
      risk: "amber";
    };
  };
};
type BackupControlOutbox = {
  kind: "agent_control";
  idempotency_key: string;
  agent_assignment_id: string;
  queued_at: string;
  enqueue_ordinal: string;
  command: {
    confirmed_by: string;
    display_name: string;
    capabilities: Capability[];
    budget: { max_command_clp: string; max_commands: string };
  };
};
type BackupOutbox = Array<BackupFinancialOutbox | BackupControlOutbox>;
type BackupSections = {
  activities: BackupActivity[];
  agents: BackupAgent[];
  agent_changes: BackupAgentChange[];
  memory: BackupMemory;
  outbox: BackupOutbox;
  sequence: { next_enqueue_ordinal: string };
};
type BackupCounts = {
  activities: number;
  agents: number;
  agent_changes: number;
  memory_threads: number;
  messages: number;
  outbox: number;
};
type BackupSectionDigests = Record<SectionName, string>;

export type LocalBackupBundle = {
  protocol_version: SupportedBackupVersion;
  canonicalization: typeof LOCAL_BACKUP_CANONICALIZATION;
  schema_version: SupportedStateSchemaVersion;
  profile_id: string;
  space: LocalSpace;
  created_at: string;
  counts: BackupCounts;
  sections: BackupSections;
  section_digests: BackupSectionDigests;
  logical_digest: string;
  bundle_digest: string;
};

export type LocalBackupPreview = {
  spaceName: string;
  createdAt: string;
  formatVersion: string;
  checksum: "correcto";
  counts: BackupCounts;
};

export type ValidatedLocalBackup = {
  bundle: LocalBackupBundle;
  importedState: BrowserPersistedState;
  outbox: OutboxItem[];
  /** Digest after the explicit legacy→current in-memory adapter. */
  restoreLogicalDigest: string;
  preview: LocalBackupPreview;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function backupError(message: string): never {
  throw new Error(`El archivo de respaldo no es válido: ${message}`);
}

function exactObject(value: unknown, fields: readonly string[], label: string): Record<string, unknown> {
  if (!isRecord(value)) backupError(`${label} debe ser un objeto`);
  const actual = Object.keys(value).sort();
  const expected = [...fields].sort();
  if (actual.length !== expected.length || actual.some((field, index) => field !== expected[index])) {
    backupError(`${label} contiene campos desconocidos o le faltan campos requeridos`);
  }
  return value;
}

function text(value: unknown, label: string, { allowEmpty = false, maximum = 100_000 } = {}): string {
  if (typeof value !== "string" || value.length > maximum || (!allowEmpty && value.length === 0)) backupError(`${label} no es texto válido`);
  if (value !== value.normalize("NFC") || [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 && code !== 9 && code !== 10 && code !== 13;
  })) backupError(`${label} no usa texto canónico seguro`);
  return value;
}

function identifier(value: unknown, label: string): string {
  const result = text(value, label, { maximum: 200 });
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(result) || result.includes("..")) backupError(`${label} no es un identificador lógico seguro`);
  return result;
}

function uuid(value: unknown, label: string): string {
  const result = text(value, label, { maximum: 36 });
  if (!UUID.test(result)) backupError(`${label} no es un UUID canónico`);
  return result;
}

function safeName(value: unknown, label: string): string {
  const result = text(value, label, { maximum: 120 });
  // The reserved demo classification is required verbatim in exported metadata.
  // Remove only that fixed phrase before applying the path/traversal guard.
  const pathCandidate = result.replace("Datos ficticios / demostración", "Datos-ficticios-demostracion");
  if (result !== result.trim() || pathCandidate.includes("..") || /[\\/]/u.test(pathCandidate)) backupError(`${label} parece una ruta o no es un nombre seguro`);
  return result;
}

function date(value: unknown, label: string): string {
  const result = text(value, label, { maximum: 40 });
  if (Number.isNaN(Date.parse(result)) || new Date(result).toISOString() !== result) backupError(`${label} no es una fecha UTC canónica`);
  return result;
}

function decimal(value: unknown, label: string, { positive = false } = {}): number {
  if (typeof value !== "string" || !DECIMAL.test(value)) backupError(`${label} no es un entero decimal canónico`);
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0 || (positive && result === 0)) backupError(`${label} está fuera del rango entero seguro`);
  return result;
}

function nullableText(value: unknown, label: string, allowEmpty = false): string | null {
  return value === null ? null : text(value, label, { allowEmpty });
}

function payment(value: unknown, kind: IntentKind, label: string): PaymentMethod | null {
  const valid = kind === "credit"
    ? value === null
    : value === "efectivo" || value === "transferencia" || value === "otro";
  if (!valid) backupError(`${label} no coincide con el tipo de movimiento`);
  return value as PaymentMethod | null;
}

function intent(value: unknown, label: string): IntentKind {
  if (value !== "sale" && value !== "credit" && value !== "payment" && value !== "expense") backupError(`${label} no es un tipo económico conocido`);
  return value;
}

function syncState(value: unknown, label: string): SyncState {
  if (value !== "queued" && value !== "confirmed" && value !== "error" && value !== "denied") backupError(`${label} no es un estado conocido`);
  return value;
}

function capabilityList(value: unknown, label: string): Capability[] {
  if (!Array.isArray(value)) backupError(`${label} no es una lista`);
  const result = value.map((entry, index) => {
    if (!capabilities.includes(entry as Capability)) backupError(`${label}[${index}] no es un permiso conocido`);
    return entry as Capability;
  });
  if (new Set(result).size !== result.length || JSON.stringify(result) !== JSON.stringify([...result].sort())) {
    backupError(`${label} contiene permisos duplicados o fuera de orden canónico`);
  }
  return result;
}

function count(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) backupError(`${label} no es un conteo seguro`);
  return Number(value);
}

function sha(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256.test(value)) backupError(`${label} no es un SHA-256 canónico`);
  return value;
}

function canonicalValue(value: unknown): unknown {
  if (typeof value === "string") return value.normalize("NFC");
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (isRecord(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key.normalize("NFC"), canonicalValue(value[key])]));
  }
  return value;
}

export function canonicalStringify(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

export async function sha256Canonical(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalStringify(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function toRemoteEvent(value: SyncAck["accepted_event"] | undefined): BackupRemoteEvent | null {
  if (!value) return null;
  return {
    id: value.id,
    sequence: String(value.sequence),
    agent_assignment_id: value.agent_assignment_id,
    kind: value.kind,
    amount_clp: String(value.amount),
    description: value.description,
    person: value.person,
    payment_method: value.payment_method,
    command_key: value.command_key,
  };
}

function toRemoteReceipt(value: SyncAck["receipt"] | undefined): BackupRemoteReceipt | null {
  if (!value) return null;
  return {
    id: value.id,
    command_key: value.command_key,
    agent_assignment_id: value.agent_assignment_id,
    ledger_event_id: value.ledger_event_id,
    kind: value.kind,
    amount_clp: String(value.amount),
    payment_method: value.payment_method,
  };
}

function toDenial(value: DenialReceipt | undefined): BackupDenial | null {
  if (!value) return null;
  return {
    id: value.id,
    command_key: value.command_key,
    agent_assignment_id: value.agent_assignment_id,
    reason: value.reason,
    message: value.message,
    required_capability: value.required_capability,
    kind: value.kind,
    amount_clp: String(value.amount),
    payment_method: value.payment_method,
    max_command_clp: value.max_command_clp === null ? null : String(value.max_command_clp),
    remaining_commands: value.remaining_commands === null ? null : String(value.remaining_commands),
  };
}

function sectionsFromSnapshot(
  snapshot: LocalRecoverySnapshot<BrowserPersistedState>,
  profileId: string,
  space: LocalSpace,
): BackupSections {
  const activities = snapshot.state.activities.filter((entry) => entry.spaceId === space.id).map((entry, index): BackupActivity => ({
    local_order: String(index + 1),
    id: entry.id,
    agent_assignment_id: entry.agentAssignmentId,
    kind: entry.kind,
    description: entry.description,
    amount_clp: String(entry.amountClp),
    person: entry.person.trim() ? entry.person : null,
    payment_method: entry.paymentMethod,
    created_at: entry.createdAt,
    idempotency_key: entry.receipt,
    sync_status: entry.syncStatus,
    sync_error: entry.syncError ?? null,
    remote_event: toRemoteEvent(entry.remoteEvent),
    remote_receipt: toRemoteReceipt(entry.remoteReceipt),
    denial_receipt: toDenial(entry.denialReceipt),
  }));
  const agents = snapshot.state.agents.filter((entry) => entry.spaceId === space.id).map((entry, index): BackupAgent => ({
    local_order: String(index + 1),
    id: entry.id,
    name: entry.name,
    role: entry.role,
    capabilities: [...entry.capabilities].sort(),
    max_command_clp: String(entry.maxCommandClp),
    max_commands: String(entry.maxCommands),
    sync_status: entry.syncStatus,
    sync_error: entry.syncError ?? null,
    remote_receipt_id: entry.remoteReceiptId ?? null,
    pending_change_id: entry.pendingChangeId ?? null,
  }));
  const agentChanges = snapshot.state.agentChanges.filter((entry) => entry.spaceId === space.id).map((entry, index): BackupAgentChange => ({
    local_order: String(index + 1),
    id: entry.id,
    assignment_id: entry.assignmentId,
    sync_status: entry.syncStatus,
    sync_error: entry.syncError ?? null,
    remote_receipt_id: entry.remoteReceiptId ?? null,
  }));
  const scopePrefix = `${space.id}:`;
  const memory: BackupMemory = Object.entries(snapshot.state.messages)
    .filter(([scope]) => scope.startsWith(scopePrefix))
    .map(([scope, messages]) => ({
      agent_assignment_id: scope.slice(scopePrefix.length),
      messages: messages.map((message, index) => ({
        local_order: String(index + 1),
        id: message.id,
        from: message.from,
        body: message.body,
        author_name: message.authorName ?? null,
      })),
    }))
    .sort((left, right) => left.agent_assignment_id.localeCompare(right.agent_assignment_id));
  const outbox: BackupOutbox = snapshot.outbox.filter((entry) => entry.spaceId === space.id).map((entry) => {
    if (entry.kind === "agent_control") {
      return {
        kind: "agent_control",
        idempotency_key: entry.id,
        agent_assignment_id: entry.assignmentId,
        queued_at: entry.queuedAt,
        enqueue_ordinal: String(entry.enqueueOrdinal),
        command: {
          confirmed_by: entry.command.confirmed_by,
          display_name: entry.command.display_name,
          capabilities: [...entry.command.capabilities].sort(),
          budget: {
            max_command_clp: String(entry.command.budget.max_command_clp),
            max_commands: String(entry.command.budget.max_commands),
          },
        },
      } satisfies BackupControlOutbox;
    }
    return {
      kind: "financial",
      idempotency_key: entry.id,
      agent_assignment_id: entry.command.proposal.agent_assignment_id,
      queued_at: entry.queuedAt,
      enqueue_ordinal: String(entry.enqueueOrdinal),
      command: {
        confirmed_by: entry.command.confirmed_by,
        proposal: {
          id: entry.command.proposal.id,
          kind: entry.command.proposal.kind,
          description: entry.command.proposal.description,
          amount_clp: String(entry.command.proposal.amount),
          person: entry.command.proposal.person,
          payment_method: entry.command.proposal.payment_method,
          risk: entry.command.proposal.risk,
        },
      },
    } satisfies BackupFinancialOutbox;
  });
  return {
    activities,
    agents,
    agent_changes: agentChanges,
    memory,
    outbox,
    sequence: { next_enqueue_ordinal: String(snapshot.nextEnqueueOrdinal) },
  };
}

function countsFor(sections: BackupSections): BackupCounts {
  return {
    activities: sections.activities.length,
    agents: sections.agents.length,
    agent_changes: sections.agent_changes.length,
    memory_threads: sections.memory.length,
    messages: sections.memory.reduce((total, thread) => total + thread.messages.length, 0),
    outbox: sections.outbox.length,
  };
}

function logicalValue(bundle: Omit<LocalBackupBundle, "section_digests" | "logical_digest" | "bundle_digest" | "created_at">): unknown {
  return {
    protocol_version: bundle.protocol_version,
    canonicalization: bundle.canonicalization,
    schema_version: bundle.schema_version,
    profile_id: bundle.profile_id,
    space: bundle.space,
    counts: bundle.counts,
    sections: bundle.sections,
  };
}

async function buildBundleFromSnapshot(
  snapshot: LocalRecoverySnapshot<BrowserPersistedState>,
  profileId: string,
  space: LocalSpace,
  createdAt: string,
): Promise<LocalBackupBundle> {
  const sections = sectionsFromSnapshot(snapshot, profileId, space);
  const counts = countsFor(sections);
  const sectionDigests = Object.fromEntries(await Promise.all(sectionNames.map(async (name) => [name, await sha256Canonical(sections[name])]))) as BackupSectionDigests;
  const foundation = {
    protocol_version: LOCAL_BACKUP_VERSION,
    canonicalization: LOCAL_BACKUP_CANONICALIZATION,
    schema_version: LOCAL_STATE_SCHEMA_VERSION,
    profile_id: profileId,
    space,
    counts,
    sections,
  } satisfies Omit<LocalBackupBundle, "created_at" | "section_digests" | "logical_digest" | "bundle_digest">;
  const logicalDigest = await sha256Canonical(logicalValue(foundation));
  const unsigned = {
    ...foundation,
    created_at: createdAt,
    section_digests: sectionDigests,
    logical_digest: logicalDigest,
  };
  return { ...unsigned, bundle_digest: await sha256Canonical(unsigned) };
}

export async function createLocalBackup(
  profileId: string,
  space: LocalSpace,
  emptyState: BrowserPersistedState,
  createdAt = new Date().toISOString(),
): Promise<{ bundle: LocalBackupBundle; contents: string; filename: string }> {
  const finishOperation = beginLocalOperation("backup");
  try {
  const snapshot = await readLocalRecoverySnapshot(emptyState);
  const bundle = await buildBundleFromSnapshot(snapshot, profileId, space, createdAt);
  // Canonicalize once. The writer still passes the same bytes through its
  // strict reader before any file is offered.
  const serialized = canonicalStringify(bundle);
  await validateLocalBackup(serialized, profileId, space);
  const day = createdAt.slice(0, 10);
  const slug = space.name.normalize("NFD").replace(/[\u0300-\u036f]/gu, "").toLocaleLowerCase("es-CL")
    .replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 48) || "espacio";
  return {
    bundle,
    contents: `${serialized}\n`,
    filename: `rutbusiness-${slug}-${day}.respaldo-local.json`,
  };
  } finally {
    finishOperation();
  }
}

function validateSpace(value: unknown): LocalSpace {
  const record = exactObject(value, ["id", "name", "kind"], "space");
  const kind = record.kind;
  if (kind !== "negocio" && kind !== "proyecto") backupError("space.kind no es conocido");
  return { id: uuid(record.id, "space.id"), name: safeName(record.name, "space.name"), kind };
}

function validateCounts(value: unknown): BackupCounts {
  const record = exactObject(value, ["activities", "agents", "agent_changes", "memory_threads", "messages", "outbox"], "counts");
  return {
    activities: count(record.activities, "counts.activities"),
    agents: count(record.agents, "counts.agents"),
    agent_changes: count(record.agent_changes, "counts.agent_changes"),
    memory_threads: count(record.memory_threads, "counts.memory_threads"),
    messages: count(record.messages, "counts.messages"),
    outbox: count(record.outbox, "counts.outbox"),
  };
}

function validateRemoteEvent(value: unknown, label: string): BackupRemoteEvent {
  const record = exactObject(value, ["id", "sequence", "agent_assignment_id", "kind", "amount_clp", "description", "person", "payment_method", "command_key"], label);
  const kind = intent(record.kind, `${label}.kind`);
  return {
    id: uuid(record.id, `${label}.id`),
    sequence: String(decimal(record.sequence, `${label}.sequence`, { positive: true })),
    agent_assignment_id: uuid(record.agent_assignment_id, `${label}.agent_assignment_id`),
    kind,
    amount_clp: String(decimal(record.amount_clp, `${label}.amount_clp`, { positive: true })),
    description: text(record.description, `${label}.description`),
    person: nullableText(record.person, `${label}.person`),
    payment_method: payment(record.payment_method, kind, `${label}.payment_method`),
    command_key: uuid(record.command_key, `${label}.command_key`),
  };
}

function validateRemoteReceipt(value: unknown, label: string): BackupRemoteReceipt {
  const record = exactObject(value, ["id", "command_key", "agent_assignment_id", "ledger_event_id", "kind", "amount_clp", "payment_method"], label);
  const kind = intent(record.kind, `${label}.kind`);
  return {
    id: uuid(record.id, `${label}.id`),
    command_key: uuid(record.command_key, `${label}.command_key`),
    agent_assignment_id: uuid(record.agent_assignment_id, `${label}.agent_assignment_id`),
    ledger_event_id: uuid(record.ledger_event_id, `${label}.ledger_event_id`),
    kind,
    amount_clp: String(decimal(record.amount_clp, `${label}.amount_clp`, { positive: true })),
    payment_method: payment(record.payment_method, kind, `${label}.payment_method`),
  };
}

function validateDenial(value: unknown, label: string): BackupDenial {
  const record = exactObject(value, ["id", "command_key", "agent_assignment_id", "reason", "message", "required_capability", "kind", "amount_clp", "payment_method", "max_command_clp", "remaining_commands"], label);
  const kind = intent(record.kind, `${label}.kind`);
  const reasons = ["missing_capability", "command_amount_exceeded", "command_budget_exhausted"];
  if (!reasons.includes(String(record.reason))) backupError(`${label}.reason no es conocido`);
  if (!capabilities.includes(record.required_capability as Capability)) backupError(`${label}.required_capability no es conocido`);
  const nullableDecimal = (candidate: unknown, field: string) => candidate === null ? null : String(decimal(candidate, field));
  return {
    id: uuid(record.id, `${label}.id`),
    command_key: uuid(record.command_key, `${label}.command_key`),
    agent_assignment_id: uuid(record.agent_assignment_id, `${label}.agent_assignment_id`),
    reason: record.reason as BackupDenial["reason"],
    message: text(record.message, `${label}.message`),
    required_capability: record.required_capability as Capability,
    kind,
    amount_clp: String(decimal(record.amount_clp, `${label}.amount_clp`, { positive: true })),
    payment_method: payment(record.payment_method, kind, `${label}.payment_method`),
    max_command_clp: nullableDecimal(record.max_command_clp, `${label}.max_command_clp`),
    remaining_commands: nullableDecimal(record.remaining_commands, `${label}.remaining_commands`),
  };
}

function validateActivities(value: unknown, profileId: string, spaceId: string): BackupActivity[] {
  if (!Array.isArray(value)) backupError("sections.activities no es una lista");
  const ids = new Set<string>();
  const keys = new Set<string>();
  const events = new Set<string>();
  const receipts = new Set<string>();
  const sequences = new Set<number>();
  let previousSequence = 0;
  return value.map((entry, index) => {
    const label = `sections.activities[${index}]`;
    const record = exactObject(entry, ["local_order", "id", "agent_assignment_id", "kind", "description", "amount_clp", "person", "payment_method", "created_at", "idempotency_key", "sync_status", "sync_error", "remote_event", "remote_receipt", "denial_receipt"], label);
    if (decimal(record.local_order, `${label}.local_order`, { positive: true }) !== index + 1) backupError(`${label}.local_order no es continuo`);
    const id = uuid(record.id, `${label}.id`);
    const key = uuid(record.idempotency_key, `${label}.idempotency_key`);
    if (ids.has(id) || keys.has(key)) backupError("hay IDs lógicos duplicados en activities");
    ids.add(id); keys.add(key);
    const kind = intent(record.kind, `${label}.kind`);
    const amount = decimal(record.amount_clp, `${label}.amount_clp`, { positive: true });
    const status = syncState(record.sync_status, `${label}.sync_status`);
    const syncError = nullableText(record.sync_error, `${label}.sync_error`);
    const remoteEvent = record.remote_event === null ? null : validateRemoteEvent(record.remote_event, `${label}.remote_event`);
    const remoteReceipt = record.remote_receipt === null ? null : validateRemoteReceipt(record.remote_receipt, `${label}.remote_receipt`);
    const denial = record.denial_receipt === null ? null : validateDenial(record.denial_receipt, `${label}.denial_receipt`);
    const activity: BackupActivity = {
      local_order: String(index + 1), id,
      agent_assignment_id: uuid(record.agent_assignment_id, `${label}.agent_assignment_id`),
      kind,
      description: text(record.description, `${label}.description`),
      amount_clp: String(amount),
      person: nullableText(record.person, `${label}.person`),
      payment_method: payment(record.payment_method, kind, `${label}.payment_method`),
      created_at: date(record.created_at, `${label}.created_at`),
      idempotency_key: key,
      sync_status: status,
      sync_error: syncError,
      remote_event: remoteEvent,
      remote_receipt: remoteReceipt,
      denial_receipt: denial,
    };
    const financialItem = financialOutboxForActivity(activity, profileId, spaceId, index + 1);
    if (status === "confirmed") {
      if (!remoteEvent || !remoteReceipt || denial || syncError) backupError(`${label} tiene una confirmación incompleta o contradictoria`);
      const sequence = decimal(remoteEvent.sequence, `${label}.remote_event.sequence`, { positive: true });
      if (sequence <= previousSequence || sequences.has(sequence)) backupError("las secuencias/ACK confirmados retroceden o se duplican");
      previousSequence = sequence; sequences.add(sequence);
      if (events.has(remoteEvent.id) || receipts.has(remoteReceipt.id)) backupError("hay IDs remotos duplicados");
      events.add(remoteEvent.id); receipts.add(remoteReceipt.id);
      validateAck(financialItem, runtimeAck(activity, spaceId));
    } else if (status === "denied") {
      if (!denial || remoteEvent || remoteReceipt || syncError !== denial.message) backupError(`${label} tiene una revisión rechazada inconsistente`);
      validateDenialReceipt(financialItem, runtimeDenial(denial, spaceId));
    } else if (remoteEvent || remoteReceipt || denial || (status === "queued" && syncError !== null) || (status === "error" && !syncError)) {
      backupError(`${label} mezcla estado pendiente con recibos o errores inconsistentes`);
    }
    return activity;
  });
}

function validateAgents(value: unknown): BackupAgent[] {
  if (!Array.isArray(value)) backupError("sections.agents no es una lista");
  const ids = new Set<string>();
  return value.map((entry, index) => {
    const label = `sections.agents[${index}]`;
    const record = exactObject(entry, ["local_order", "id", "name", "role", "capabilities", "max_command_clp", "max_commands", "sync_status", "sync_error", "remote_receipt_id", "pending_change_id"], label);
    if (decimal(record.local_order, `${label}.local_order`, { positive: true }) !== index + 1) backupError(`${label}.local_order no es continuo`);
    const id = uuid(record.id, `${label}.id`);
    if (ids.has(id)) backupError("hay IDs lógicos duplicados en agents");
    ids.add(id);
    const status = syncState(record.sync_status, `${label}.sync_status`);
    if (status === "denied") backupError(`${label}.sync_status no corresponde a control de agentes`);
    const syncError = nullableText(record.sync_error, `${label}.sync_error`);
    const remoteReceipt = record.remote_receipt_id === null ? null : uuid(record.remote_receipt_id, `${label}.remote_receipt_id`);
    const pending = record.pending_change_id === null ? null : uuid(record.pending_change_id, `${label}.pending_change_id`);
    if ((status === "queued" && (!pending || syncError || remoteReceipt)) || (status === "error" && (!pending || !syncError || remoteReceipt)) || (status === "confirmed" && (pending || syncError))) {
      backupError(`${label} contiene campos de revisión de control inconsistentes`);
    }
    return {
      local_order: String(index + 1), id,
      name: safeName(record.name, `${label}.name`),
      role: text(record.role, `${label}.role`, { maximum: 200 }),
      capabilities: capabilityList(record.capabilities, `${label}.capabilities`),
      max_command_clp: String(decimal(record.max_command_clp, `${label}.max_command_clp`, { positive: true })),
      max_commands: String(decimal(record.max_commands, `${label}.max_commands`, { positive: true })),
      sync_status: status,
      sync_error: syncError,
      remote_receipt_id: remoteReceipt,
      pending_change_id: pending,
    };
  });
}

function validateAgentChanges(value: unknown): BackupAgentChange[] {
  if (!Array.isArray(value)) backupError("sections.agent_changes no es una lista");
  const ids = new Set<string>();
  return value.map((entry, index) => {
    const label = `sections.agent_changes[${index}]`;
    const record = exactObject(entry, ["local_order", "id", "assignment_id", "sync_status", "sync_error", "remote_receipt_id"], label);
    if (decimal(record.local_order, `${label}.local_order`, { positive: true }) !== index + 1) backupError(`${label}.local_order no es continuo`);
    const id = uuid(record.id, `${label}.id`);
    if (ids.has(id)) backupError("hay IDs lógicos duplicados en agent_changes");
    ids.add(id);
    const status = syncState(record.sync_status, `${label}.sync_status`);
    if (status === "denied") backupError(`${label}.sync_status no corresponde a control de agentes`);
    const syncError = nullableText(record.sync_error, `${label}.sync_error`);
    const remoteReceipt = record.remote_receipt_id === null ? null : uuid(record.remote_receipt_id, `${label}.remote_receipt_id`);
    if ((status === "queued" && (syncError || remoteReceipt)) || (status === "error" && (!syncError || remoteReceipt)) || (status === "confirmed" && (syncError || !remoteReceipt))) {
      backupError(`${label} contiene un ACK/estado inconsistente`);
    }
    return { local_order: String(index + 1), id, assignment_id: uuid(record.assignment_id, `${label}.assignment_id`), sync_status: status, sync_error: syncError, remote_receipt_id: remoteReceipt };
  });
}

function validateMemory(value: unknown): BackupMemory {
  if (!Array.isArray(value)) backupError("sections.memory no es una lista");
  const threads = new Set<string>();
  const messageIds = new Set<string>();
  let previousAssignment = "";
  return value.map((entry, threadIndex) => {
    const label = `sections.memory[${threadIndex}]`;
    const record = exactObject(entry, ["agent_assignment_id", "messages"], label);
    const assignmentId = uuid(record.agent_assignment_id, `${label}.agent_assignment_id`);
    if (threads.has(assignmentId) || (previousAssignment && assignmentId.localeCompare(previousAssignment) <= 0)) backupError("memory contiene scopes duplicados o fuera de orden canónico");
    previousAssignment = assignmentId; threads.add(assignmentId);
    if (!Array.isArray(record.messages)) backupError(`${label}.messages no es una lista`);
    const messages = record.messages.map((message, index): BackupMessage => {
      const messageLabel = `${label}.messages[${index}]`;
      const candidate = exactObject(message, ["local_order", "id", "from", "body", "author_name"], messageLabel);
      if (decimal(candidate.local_order, `${messageLabel}.local_order`, { positive: true }) !== index + 1) backupError(`${messageLabel}.local_order no es continuo`);
      const id = identifier(candidate.id, `${messageLabel}.id`);
      if (messageIds.has(id)) backupError("memory contiene IDs lógicos de mensaje duplicados");
      messageIds.add(id);
      if (candidate.from !== "person" && candidate.from !== "agent") backupError(`${messageLabel}.from no es conocido`);
      const author = nullableText(candidate.author_name, `${messageLabel}.author_name`);
      if ((candidate.from === "person" && author !== null) || (candidate.from === "agent" && author !== null && author.length > 120)) backupError(`${messageLabel}.author_name no coincide con su autor`);
      return { local_order: String(index + 1), id, from: candidate.from, body: text(candidate.body, `${messageLabel}.body`, { maximum: 500_000 }), author_name: author };
    });
    return { agent_assignment_id: assignmentId, messages };
  });
}

function validateOutbox(value: unknown, profileId: string): BackupOutbox {
  if (!Array.isArray(value)) backupError("sections.outbox no es una lista");
  const ids = new Set<string>();
  const ordinals = new Set<number>();
  let previousOrdinal = 0;
  return value.map((entry, index) => {
    const label = `sections.outbox[${index}]`;
    if (!isRecord(entry)) backupError(`${label} debe ser un objeto`);
    const kind = entry.kind;
    const fields = ["kind", "idempotency_key", "agent_assignment_id", "queued_at", "enqueue_ordinal", "command"];
    const record = exactObject(entry, fields, label);
    if (kind !== "financial" && kind !== "agent_control") backupError(`${label}.kind no es conocido`);
    const key = uuid(record.idempotency_key, `${label}.idempotency_key`);
    const assignmentId = uuid(record.agent_assignment_id, `${label}.agent_assignment_id`);
    const ordinal = decimal(record.enqueue_ordinal, `${label}.enqueue_ordinal`, { positive: true });
    if (ids.has(key) || ordinals.has(ordinal) || ordinal <= previousOrdinal) backupError("outbox contiene idempotencia/FIFO duplicada o regresiva");
    ids.add(key); ordinals.add(ordinal); previousOrdinal = ordinal;
    const common = { kind, idempotency_key: key, agent_assignment_id: assignmentId, queued_at: date(record.queued_at, `${label}.queued_at`), enqueue_ordinal: String(ordinal) };
    if (kind === "financial") {
      const command = exactObject(record.command, ["confirmed_by", "proposal"], `${label}.command`);
      if (uuid(command.confirmed_by, `${label}.command.confirmed_by`) !== profileId) backupError(`${label} pertenece a otro perfil`);
      const proposal = exactObject(command.proposal, ["id", "kind", "description", "amount_clp", "person", "payment_method", "risk"], `${label}.command.proposal`);
      const intentKind = intent(proposal.kind, `${label}.command.proposal.kind`);
      if (proposal.risk !== "amber") backupError(`${label}.command.proposal.risk no es conocido`);
      return {
        ...common, kind: "financial",
        command: {
          confirmed_by: profileId,
          proposal: {
            id: uuid(proposal.id, `${label}.command.proposal.id`),
            kind: intentKind,
            description: text(proposal.description, `${label}.command.proposal.description`),
            amount_clp: String(decimal(proposal.amount_clp, `${label}.command.proposal.amount_clp`, { positive: true })),
            person: nullableText(proposal.person, `${label}.command.proposal.person`),
            payment_method: payment(proposal.payment_method, intentKind, `${label}.command.proposal.payment_method`),
            risk: "amber",
          },
        },
      };
    }
    const command = exactObject(record.command, ["confirmed_by", "display_name", "capabilities", "budget"], `${label}.command`);
    if (uuid(command.confirmed_by, `${label}.command.confirmed_by`) !== profileId) backupError(`${label} pertenece a otro perfil`);
    const budget = exactObject(command.budget, ["max_command_clp", "max_commands"], `${label}.command.budget`);
    return {
      ...common, kind: "agent_control",
      command: {
        confirmed_by: profileId,
        display_name: safeName(command.display_name, `${label}.command.display_name`),
        capabilities: capabilityList(command.capabilities, `${label}.command.capabilities`),
        budget: {
          max_command_clp: String(decimal(budget.max_command_clp, `${label}.command.budget.max_command_clp`, { positive: true })),
          max_commands: String(decimal(budget.max_commands, `${label}.command.budget.max_commands`, { positive: true })),
        },
      },
    };
  });
}

function validateSections(value: unknown, profileId: string, spaceId: string): BackupSections {
  const record = exactObject(value, sectionNames, "sections");
  const sequence = exactObject(record.sequence, ["next_enqueue_ordinal"], "sections.sequence");
  const sections: BackupSections = {
    activities: validateActivities(record.activities, profileId, spaceId),
    agents: validateAgents(record.agents),
    agent_changes: validateAgentChanges(record.agent_changes),
    memory: validateMemory(record.memory),
    outbox: validateOutbox(record.outbox, profileId),
    sequence: { next_enqueue_ordinal: String(decimal(sequence.next_enqueue_ordinal, "sections.sequence.next_enqueue_ordinal")) },
  };
  validateSectionRelationships(sections, profileId, spaceId);
  return sections;
}

function financialOutboxForActivity(activity: BackupActivity, profileId: string, spaceId: string, ordinal: number): Extract<OutboxItem, { kind?: "financial" }> {
  return {
    kind: "financial",
    id: activity.idempotency_key,
    spaceId,
    assignmentId: activity.agent_assignment_id,
    queuedAt: activity.created_at,
    enqueueOrdinal: ordinal,
    command: {
      idempotency_key: activity.idempotency_key,
      confirmed_by: profileId,
      proposal: {
        id: activity.id,
        space_id: spaceId,
        agent_assignment_id: activity.agent_assignment_id,
        kind: activity.kind,
        description: activity.description,
        amount: Number(activity.amount_clp),
        person: activity.person,
        payment_method: activity.payment_method,
        risk: "amber",
      },
    },
  };
}

function runtimeAck(activity: BackupActivity, spaceId: string): SyncAck {
  const event = activity.remote_event;
  const receipt = activity.remote_receipt;
  if (!event || !receipt) backupError("activity confirmada sin ACK completo");
  return {
    protocol_version: "rutbusiness.sync.ack.v1",
    space_id: spaceId,
    idempotency_key: activity.idempotency_key,
    accepted_event: {
      id: event.id, sequence: Number(event.sequence), space_id: spaceId,
      agent_assignment_id: event.agent_assignment_id, kind: event.kind, amount: Number(event.amount_clp),
      description: event.description, person: event.person, payment_method: event.payment_method, command_key: event.command_key,
    },
    receipt: {
      id: receipt.id, command_key: receipt.command_key, space_id: spaceId,
      agent_assignment_id: receipt.agent_assignment_id, ledger_event_id: receipt.ledger_event_id,
      kind: receipt.kind, amount: Number(receipt.amount_clp), payment_method: receipt.payment_method,
    },
  };
}

function runtimeDenial(denial: BackupDenial, spaceId: string): DenialReceipt {
  return {
    id: denial.id, command_key: denial.command_key, space_id: spaceId,
    agent_assignment_id: denial.agent_assignment_id, reason: denial.reason, message: denial.message,
    required_capability: denial.required_capability, kind: denial.kind, amount: Number(denial.amount_clp),
    payment_method: denial.payment_method,
    max_command_clp: denial.max_command_clp === null ? null : Number(denial.max_command_clp),
    remaining_commands: denial.remaining_commands === null ? null : Number(denial.remaining_commands),
  };
}

function runtimeOutbox(entry: BackupOutbox[number], profileId: string, spaceId: string): OutboxItem {
  if (entry.kind === "agent_control") {
    return {
      kind: "agent_control", id: entry.idempotency_key, spaceId, assignmentId: entry.agent_assignment_id,
      queuedAt: entry.queued_at, enqueueOrdinal: Number(entry.enqueue_ordinal),
      command: {
        idempotency_key: entry.idempotency_key, space_id: spaceId, agent_assignment_id: entry.agent_assignment_id,
        confirmed_by: profileId, display_name: entry.command.display_name,
        capabilities: entry.command.capabilities,
        budget: { max_command_clp: Number(entry.command.budget.max_command_clp), max_commands: Number(entry.command.budget.max_commands) },
      },
    };
  }
  return {
    kind: "financial", id: entry.idempotency_key, spaceId, assignmentId: entry.agent_assignment_id,
    queuedAt: entry.queued_at, enqueueOrdinal: Number(entry.enqueue_ordinal),
    command: {
      idempotency_key: entry.idempotency_key, confirmed_by: profileId,
      proposal: {
        id: entry.command.proposal.id, space_id: spaceId, agent_assignment_id: entry.agent_assignment_id,
        kind: entry.command.proposal.kind, description: entry.command.proposal.description,
        amount: Number(entry.command.proposal.amount_clp), person: entry.command.proposal.person,
        payment_method: entry.command.proposal.payment_method, risk: "amber",
      },
    },
  };
}

function validateSectionRelationships(sections: BackupSections, profileId: string, spaceId: string): void {
  const agentIds = new Set(sections.agents.map((agent) => agent.id));
  const activityKeys = new Set(sections.activities.map((activity) => activity.idempotency_key));
  const changeIds = new Set(sections.agent_changes.map((change) => change.id));
  for (const id of changeIds) if (activityKeys.has(id)) backupError("una clave idempotente se reutiliza entre economía y control");
  for (const activity of sections.activities) if (!agentIds.has(activity.agent_assignment_id)) backupError("una activity apunta a una asignación ausente");
  for (const thread of sections.memory) if (!agentIds.has(thread.agent_assignment_id)) backupError("memory apunta a una asignación ausente");
  for (const change of sections.agent_changes) if (!agentIds.has(change.assignment_id)) backupError("agent_changes apunta a una asignación ausente");

  const outboxById = new Map(sections.outbox.map((entry) => [entry.idempotency_key, entry]));
  for (const activity of sections.activities) {
    const queued = outboxById.get(activity.idempotency_key);
    if (activity.sync_status === "queued" || activity.sync_status === "error") {
      if (!queued || queued.kind !== "financial") backupError("una revisión económica pendiente perdió su comando idempotente");
      const proposal = queued.command.proposal;
      if (queued.agent_assignment_id !== activity.agent_assignment_id || proposal.id !== activity.id || proposal.kind !== activity.kind
        || proposal.description !== activity.description || proposal.amount_clp !== activity.amount_clp || proposal.person !== activity.person
        || proposal.payment_method !== activity.payment_method) backupError("una clave idempotente conserva un payload económico cambiado");
    } else if (queued) backupError("un movimiento terminal todavía aparece en outbox");
  }
  for (const queued of sections.outbox) {
    if (!agentIds.has(queued.agent_assignment_id)) backupError("outbox apunta a una asignación ausente");
    if (queued.kind === "financial" && !activityKeys.has(queued.idempotency_key)) backupError("outbox contiene un comando económico sin revisión local");
    if (queued.kind === "agent_control" && !changeIds.has(queued.idempotency_key)) backupError("outbox contiene control sin historial local");
  }
  for (const change of sections.agent_changes) {
    const queued = outboxById.get(change.id);
    if (change.sync_status === "queued" || change.sync_status === "error") {
      if (!queued || queued.kind !== "agent_control" || queued.agent_assignment_id !== change.assignment_id) backupError("un control pendiente perdió o cambió su comando idempotente");
    } else if (queued) backupError("un control confirmado todavía aparece en outbox");
  }
  for (const agent of sections.agents) {
    if (!agent.pending_change_id) continue;
    const queued = outboxById.get(agent.pending_change_id);
    if (!queued || queued.kind !== "agent_control" || queued.agent_assignment_id !== agent.id
      || queued.command.display_name !== agent.name
      || JSON.stringify(queued.command.capabilities) !== JSON.stringify(agent.capabilities)
      || queued.command.budget.max_command_clp !== agent.max_command_clp
      || queued.command.budget.max_commands !== agent.max_commands) backupError("los campos revisados del control pendiente no coinciden");
  }
  const next = Number(sections.sequence.next_enqueue_ordinal);
  if (sections.outbox.some((entry) => Number(entry.enqueue_ordinal) > next)) backupError("outbox supera la siguiente secuencia local");
  // Runtime validators repeat all economic ACK/receipt bindings after adapting
  // canonical CLP strings back to the existing browser contract.
  for (const activity of sections.activities.filter((entry) => entry.sync_status === "confirmed")) {
    validateAck(financialOutboxForActivity(activity, profileId, spaceId, 1), runtimeAck(activity, spaceId));
  }
}

function stateFromSections(sections: BackupSections, profileId: string, space: LocalSpace): { state: BrowserPersistedState; outbox: OutboxItem[] } {
  const activities: BrowserActivity[] = sections.activities.map((entry) => {
    const ack = entry.remote_event && entry.remote_receipt ? runtimeAck(entry, space.id) : undefined;
    const denial = entry.denial_receipt ? runtimeDenial(entry.denial_receipt, space.id) : undefined;
    return {
      id: entry.id, spaceId: space.id, agentAssignmentId: entry.agent_assignment_id,
      kind: entry.kind, description: entry.description, amount: entry.amount_clp, amountClp: Number(entry.amount_clp),
      person: entry.person ?? "", paymentMethod: entry.payment_method, createdAt: entry.created_at, receipt: entry.idempotency_key,
      syncStatus: entry.sync_status,
      ...(entry.sync_error === null ? {} : { syncError: entry.sync_error }),
      ...(ack ? { remoteEventId: ack.accepted_event.id, remoteReceiptId: ack.receipt.id, remoteSequence: ack.accepted_event.sequence, remoteEvent: ack.accepted_event, remoteReceipt: ack.receipt } : {}),
      ...(denial ? { denialReceipt: denial } : {}),
    };
  });
  const agents: BrowserAgent[] = sections.agents.map((entry) => ({
    id: entry.id, name: entry.name, role: entry.role, spaceId: space.id, capabilities: entry.capabilities,
    maxCommandClp: Number(entry.max_command_clp), maxCommands: Number(entry.max_commands), syncStatus: entry.sync_status,
    ...(entry.sync_error === null ? {} : { syncError: entry.sync_error }),
    ...(entry.remote_receipt_id === null ? {} : { remoteReceiptId: entry.remote_receipt_id }),
    ...(entry.pending_change_id === null ? {} : { pendingChangeId: entry.pending_change_id }),
  }));
  const agentChanges: BrowserAgentChange[] = sections.agent_changes.map((entry) => ({
    id: entry.id, spaceId: space.id, assignmentId: entry.assignment_id, syncStatus: entry.sync_status,
    ...(entry.sync_error === null ? {} : { syncError: entry.sync_error }),
    ...(entry.remote_receipt_id === null ? {} : { remoteReceiptId: entry.remote_receipt_id }),
  }));
  const messages = Object.fromEntries(sections.memory.map((thread) => [`${space.id}:${thread.agent_assignment_id}`, thread.messages.map((message) => ({
    id: message.id, from: message.from, body: message.body, ...(message.author_name === null ? {} : { authorName: message.author_name }),
  }))]));
  return {
    state: { activities, agents, agentChanges, messages },
    outbox: sections.outbox.map((entry) => runtimeOutbox(entry, profileId, space.id)),
  };
}

export async function validateLocalBackup(contents: string, expectedProfileId: string, expectedSpace: string | LocalSpace): Promise<ValidatedLocalBackup> {
  if (new TextEncoder().encode(contents).byteLength > MAX_BUNDLE_BYTES) backupError("supera el límite local de 50 MiB");
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents) as unknown;
  } catch {
    backupError("el JSON está truncado o mal formado; elige nuevamente el archivo original");
  }
  const record = exactObject(parsed, ["protocol_version", "canonicalization", "schema_version", "profile_id", "space", "created_at", "counts", "sections", "section_digests", "logical_digest", "bundle_digest"], "bundle");
  if (record.protocol_version !== LEGACY_LOCAL_BACKUP_VERSION && record.protocol_version !== LOCAL_BACKUP_VERSION) {
    backupError("la versión del formato no es compatible con esta aplicación; no se importó nada");
  }
  const protocolVersion = record.protocol_version as SupportedBackupVersion;
  const expectedSchema = LOCAL_BACKUP_COMPATIBILITY[protocolVersion];
  if (record.canonicalization !== LOCAL_BACKUP_CANONICALIZATION || record.schema_version !== expectedSchema) {
    backupError("la pareja versión/esquema fue omitida o no es compatible; no se importó nada");
  }
  const schemaVersion = record.schema_version as SupportedStateSchemaVersion;
  const profileId = uuid(record.profile_id, "profile_id");
  if (profileId !== expectedProfileId) backupError("pertenece a otro perfil local");
  const space = validateSpace(record.space);
  const expectedSpaceId = typeof expectedSpace === "string" ? expectedSpace : expectedSpace.id;
  if (space.id !== expectedSpaceId) backupError("pertenece a otro espacio; cambia al espacio indicado antes de restaurar");
  if (typeof expectedSpace !== "string" && (space.name !== expectedSpace.name || space.kind !== expectedSpace.kind)) {
    backupError("la identidad visible del espacio no coincide con este perfil local");
  }
  const createdAt = date(record.created_at, "created_at");
  const counts = validateCounts(record.counts);
  const sections = validateSections(record.sections, profileId, space.id);
  const sectionDigestRecord = exactObject(record.section_digests, sectionNames, "section_digests");
  const sectionDigests = Object.fromEntries(sectionNames.map((name) => [name, sha(sectionDigestRecord[name], `section_digests.${name}`)])) as BackupSectionDigests;
  const logicalDigest = sha(record.logical_digest, "logical_digest");
  const bundleDigest = sha(record.bundle_digest, "bundle_digest");
  const bundle: LocalBackupBundle = {
    protocol_version: protocolVersion,
    canonicalization: LOCAL_BACKUP_CANONICALIZATION,
    schema_version: schemaVersion,
    profile_id: profileId,
    space,
    created_at: createdAt,
    counts,
    sections,
    section_digests: sectionDigests,
    logical_digest: logicalDigest,
    bundle_digest: bundleDigest,
  };
  const unsigned = {
    protocol_version: bundle.protocol_version, canonicalization: bundle.canonicalization, schema_version: bundle.schema_version,
    profile_id: bundle.profile_id, space: bundle.space, counts: bundle.counts, sections: bundle.sections,
    created_at: bundle.created_at, section_digests: bundle.section_digests, logical_digest: bundle.logical_digest,
  };
  if (await sha256Canonical(unsigned) !== bundle.bundle_digest) backupError("el checksum completo no coincide; el archivo pudo truncarse o cambiar");
  for (const name of sectionNames) {
    if (await sha256Canonical(bundle.sections[name]) !== bundle.section_digests[name]) backupError(`el checksum de ${name} no coincide`);
  }
  const expectedLogical = await sha256Canonical(logicalValue(bundle));
  if (expectedLogical !== bundle.logical_digest) backupError("el digest lógico completo no coincide");
  const actualCounts = countsFor(bundle.sections);
  if (canonicalStringify(actualCounts) !== canonicalStringify(bundle.counts)) backupError("los conteos no coinciden con las secciones completas");
  const restored = stateFromSections(bundle.sections, profileId, space);
  const restoreLogicalDigest = protocolVersion === LOCAL_BACKUP_VERSION
    ? bundle.logical_digest
    : await sha256Canonical(logicalValue({
      ...bundle,
      protocol_version: LOCAL_BACKUP_VERSION,
      schema_version: LOCAL_STATE_SCHEMA_VERSION,
    }));
  return {
    bundle,
    importedState: restored.state,
    outbox: restored.outbox,
    restoreLogicalDigest,
    preview: { spaceName: space.name, createdAt, formatVersion: protocolVersion, checksum: "correcto", counts },
  };
}

function materializeState(imported: BrowserPersistedState, defaults: BrowserPersistedState, spaceId: string): BrowserPersistedState {
  const prefix = `${spaceId}:`;
  return {
    activities: [...defaults.activities.filter((entry) => entry.spaceId !== spaceId), ...imported.activities],
    agents: [...defaults.agents.filter((entry) => entry.spaceId !== spaceId), ...imported.agents],
    agentChanges: [...defaults.agentChanges.filter((entry) => entry.spaceId !== spaceId), ...imported.agentChanges],
    messages: {
      ...Object.fromEntries(Object.entries(defaults.messages).filter(([scope]) => !scope.startsWith(prefix))),
      ...imported.messages,
    },
  };
}

export async function restoreValidatedLocalBackup(
  validated: ValidatedLocalBackup,
  defaultState: BrowserPersistedState,
  options: LocalRestoreOptions = {},
): Promise<string> {
  const finishOperation = beginLocalOperation("restore");
  try {
  const state = materializeState(validated.importedState, defaultState, validated.bundle.space.id);
  const snapshot: LocalRecoverySnapshot<BrowserPersistedState> = {
    state,
    outbox: validated.outbox,
    nextEnqueueOrdinal: Number(validated.bundle.sections.sequence.next_enqueue_ordinal),
  };
  // Prove the adapter is logically lossless before opening the write transaction.
  const before = await buildBundleFromSnapshot(snapshot, validated.bundle.profile_id, validated.bundle.space, validated.bundle.created_at);
  if (before.logical_digest !== validated.restoreLogicalDigest) backupError("el adapter explícito de versión cambiaría el digest lógico; no se escribió nada");
  await restoreLocalRecoverySnapshot(snapshot, options);
  const reloaded = await readLocalRecoverySnapshot(defaultState);
  const after = await buildBundleFromSnapshot(reloaded, validated.bundle.profile_id, validated.bundle.space, validated.bundle.created_at);
  if (after.logical_digest !== validated.restoreLogicalDigest) {
    throw new Error("El restore terminó, pero la comprobación lógica no coincidió. No sigas trabajando y conserva el archivo original.");
  }
  return validated.bundle.logical_digest;
  } finally {
    finishOperation();
  }
}

export { isLocalRecoveryTargetEmpty };
