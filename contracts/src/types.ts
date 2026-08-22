export const COMMAND_V2 = "rutbusiness.command.v2" as const;
export const ACK_V2 = "rutbusiness.sync.ack.v2" as const;
export const ERROR_V2 = "rutbusiness.error.v2" as const;
export const CHANGE_PAGE_V2 = "rutbusiness.changes.page.v2" as const;
export const RECONCILIATION_REQUEST_V2 = "rutbusiness.reconciliation.request.v2" as const;
export const RECONCILIATION_V2 = "rutbusiness.reconciliation.v2" as const;
export const EXPORT_MANIFEST_V2 = "rutbusiness.export-manifest.v2" as const;
export const BACKUP_BUNDLE_V2 = "rutbusiness.backup-bundle.v2" as const;
export const PERSISTENCE_SCHEMA_V1 = "rutbusiness.persistence.v1" as const;
export const CANONICALIZATION_V2 = "rutbusiness.canonical-json.v1" as const;
export const MAX_SAFE_CLP_V2 = "9007199254740991" as const;
export const MAX_U64_V2 = "18446744073709551615" as const;

export type IntentKindV2 = "sale" | "credit" | "payment" | "expense";
export type PaymentMethodV2 = "efectivo" | "transferencia" | "otro";
export type CapabilityV2 = "record_sales" | "record_credit" | "record_payments" | "record_expenses";
export type ClpDecimal = string;
export type U64Decimal = string;
export type Sha256Digest = `sha256:${string}`;

export type BudgetSnapshotV2 = {
  max_command_clp: ClpDecimal;
  max_commands: U64Decimal;
  executed_commands: U64Decimal;
};

export type AuthorizationBindingV2 = {
  grant_id: string;
  grant_version: U64Decimal;
  capability: CapabilityV2;
  budget: BudgetSnapshotV2;
};

export type FinancialOperationV2 = {
  type: "record_financial";
  proposal_id: string;
  kind: IntentKindV2;
  description: string;
  amount_clp: ClpDecimal;
  person: string | null;
  payment_method: PaymentMethodV2 | null;
};

/** Every value capable of changing the economic decision is digest-bound here. */
export type MaterialBindingV2 = {
  space_id: string;
  agent_assignment_id: string;
  authorization: AuthorizationBindingV2;
  operation: FinancialOperationV2;
};

/** confirmed_by is intentionally absent: the server derives the confirmer from authorization. */
export type CommandV2 = {
  protocol_version: typeof COMMAND_V2;
  canonicalization: typeof CANONICALIZATION_V2;
  command_id: string;
  idempotency_key: string;
  binding: MaterialBindingV2;
  confirmation: {
    review_id: string;
    reviewed_at: string;
  };
  command_digest: Sha256Digest;
};

export type AcceptedEventV2 = {
  event_id: string;
  sequence: U64Decimal;
  recorded_at: string;
  server_confirmer_id: string;
  command_id: string;
  idempotency_key: string;
  command_digest: Sha256Digest;
  binding: MaterialBindingV2;
};

export type ReceiptV2 = {
  receipt_id: string;
  event_id: string;
  sequence: U64Decimal;
  recorded_at: string;
  server_confirmer_id: string;
  command_id: string;
  idempotency_key: string;
  command_digest: Sha256Digest;
  binding: MaterialBindingV2;
};

export type AckV2 = {
  protocol_version: typeof ACK_V2;
  command_protocol_version: typeof COMMAND_V2;
  canonicalization: typeof CANONICALIZATION_V2;
  command_id: string;
  idempotency_key: string;
  command_digest: Sha256Digest;
  binding: MaterialBindingV2;
  server_confirmer_id: string;
  accepted_event: AcceptedEventV2;
  receipt: ReceiptV2;
};

export const ERROR_RETRYABILITY = {
  unknown_protocol: false,
  unknown_field: false,
  invalid_uuid: false,
  malformed_money: false,
  invalid_command_digest: false,
  idempotency_conflict: false,
  validation_failed: false,
  authorization_denied: false,
  capability_denied: false,
  budget_exceeded: false,
  budget_exhausted: false,
  persistence_unavailable: true,
  temporarily_unavailable: true,
  internal_error: true,
} as const;
export type ErrorCodeV2 = keyof typeof ERROR_RETRYABILITY;

export type ErrorV2 = {
  protocol_version: typeof ERROR_V2;
  request_protocol_version: string | null;
  command_id: string | null;
  idempotency_key: string | null;
  code: ErrorCodeV2;
  retryable: boolean;
  message: string;
};

export type ReconcileEntryV2 = {
  sequence: U64Decimal;
  event_id: string;
  command_id: string;
  command_digest: Sha256Digest;
};

export type ReconciliationRequestV2 = {
  protocol_version: typeof RECONCILIATION_REQUEST_V2;
  space_id: string;
  accepted: ReconcileEntryV2[];
};

export type ReconciliationV2 = {
  protocol_version: typeof RECONCILIATION_V2;
  space_id: string;
  status: "in_sync" | "diverged";
  remote_sequence: U64Decimal;
  missing_on_client: ReconcileEntryV2[];
  unknown_to_server: ReconcileEntryV2[];
};

export type ChangeV2 = {
  change_type: "financial_accepted";
  sequence: U64Decimal;
  event: AcceptedEventV2;
  receipt: ReceiptV2;
};

export type ChangePageV2 = {
  protocol_version: typeof CHANGE_PAGE_V2;
  space_id: string;
  from_sequence: U64Decimal;
  next_cursor: string | null;
  has_more: boolean;
  changes: ChangeV2[];
};

export type ExportManifestV2 = {
  protocol_version: typeof EXPORT_MANIFEST_V2;
  canonicalization: typeof CANONICALIZATION_V2;
  export_id: string;
  account_id: string;
  space_id: string;
  created_at: string;
  contract_version: typeof COMMAND_V2;
  schema_version: typeof PERSISTENCE_SCHEMA_V1;
  sequence_start: U64Decimal;
  sequence_end: U64Decimal;
  next_sequence: U64Decimal;
  total_records: U64Decimal;
  files: Array<{
    path: string;
    media_type: string;
    bytes: U64Decimal;
    records: U64Decimal;
    sha256: Sha256Digest;
  }>;
  root_digest: Sha256Digest;
};

export type BackupBundleV2 = {
  protocol_version: typeof BACKUP_BUNDLE_V2;
  manifest: ExportManifestV2;
  files: Array<{ path: string; content: string }>;
};

type Json = null | boolean | string | Json[] | { [key: string]: Json };
type RecordValue = Record<string, unknown>;

function record(value: unknown, label: string): RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${label}: expected object`);
  return value as RecordValue;
}

function exactKeys(value: RecordValue, keys: readonly string[], label: string): void {
  const expected = new Set(keys);
  const unknown = Object.keys(value).filter((key) => !expected.has(key));
  const missing = keys.filter((key) => !Object.hasOwn(value, key));
  if (unknown.length || missing.length) {
    throw new Error(`${label}: ${unknown.length ? `unknown fields ${unknown.join(",")}` : `missing fields ${missing.join(",")}`}`);
  }
}

function literal<T extends string>(value: unknown, expected: T, label: string): T {
  if (value !== expected) throw new Error(`${label}: unsupported protocol or value`);
  return expected;
}

function uuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)) {
    throw new Error(`${label}: invalid canonical UUID`);
  }
  return value;
}

function digest(value: unknown, label: string): Sha256Digest {
  if (typeof value !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(value)) throw new Error(`${label}: invalid sha256 digest`);
  return value as Sha256Digest;
}

function u64(value: unknown, label: string, positive = false): U64Decimal {
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]*)$/u.test(value)) throw new Error(`${label}: invalid canonical decimal`);
  const parsed = BigInt(value);
  if (parsed > BigInt(MAX_U64_V2) || (positive && parsed === 0n)) throw new Error(`${label}: decimal outside u64 boundary`);
  return value;
}

function clp(value: unknown, label: string): ClpDecimal {
  if (typeof value !== "string" || !/^[1-9][0-9]*$/u.test(value) || BigInt(value) > BigInt(MAX_SAFE_CLP_V2)) {
    throw new Error(`${label}: malformed canonical CLP`);
  }
  return value;
}

function normalizedText(value: unknown, label: string, maximum: number, nullable = false): string | null {
  if (nullable && value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value !== value.trim() || value !== value.normalize("NFC")) {
    throw new Error(`${label}: text must be non-empty, trimmed NFC`);
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new Error(`${label}: unpaired surrogate`);
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) throw new Error(`${label}: unpaired surrogate`);
  }
  if ([...value].length > maximum) throw new Error(`${label}: text too long`);
  return value;
}

function timestamp(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) throw new Error(`${label}: timestamp must be UTC with milliseconds`);
  const parsed = new Date(value);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString() !== value) throw new Error(`${label}: invalid timestamp`);
  return value;
}

function capability(value: unknown, label: string): CapabilityV2 {
  if (value !== "record_sales" && value !== "record_credit" && value !== "record_payments" && value !== "record_expenses") {
    throw new Error(`${label}: unknown capability`);
  }
  return value;
}

function kind(value: unknown, label: string): IntentKindV2 {
  if (value !== "sale" && value !== "credit" && value !== "payment" && value !== "expense") throw new Error(`${label}: unknown financial kind`);
  return value;
}

function parseBudget(value: unknown, label: string): BudgetSnapshotV2 {
  const item = record(value, label);
  exactKeys(item, ["max_command_clp", "max_commands", "executed_commands"], label);
  const budget = {
    max_command_clp: clp(item.max_command_clp, `${label}.max_command_clp`),
    max_commands: u64(item.max_commands, `${label}.max_commands`, true),
    executed_commands: u64(item.executed_commands, `${label}.executed_commands`),
  };
  if (BigInt(budget.executed_commands) > BigInt(budget.max_commands)) throw new Error(`${label}: executed commands exceed snapshot limit`);
  return budget;
}

function parseAuthorization(value: unknown, label: string): AuthorizationBindingV2 {
  const item = record(value, label);
  exactKeys(item, ["grant_id", "grant_version", "capability", "budget"], label);
  return {
    grant_id: uuid(item.grant_id, `${label}.grant_id`),
    grant_version: u64(item.grant_version, `${label}.grant_version`, true),
    capability: capability(item.capability, `${label}.capability`),
    budget: parseBudget(item.budget, `${label}.budget`),
  };
}

function parseOperation(value: unknown, label: string): FinancialOperationV2 {
  const item = record(value, label);
  exactKeys(item, ["type", "proposal_id", "kind", "description", "amount_clp", "person", "payment_method"], label);
  literal(item.type, "record_financial", `${label}.type`);
  const parsedKind = kind(item.kind, `${label}.kind`);
  const payment = item.payment_method;
  if (parsedKind === "credit") {
    if (payment !== null) throw new Error(`${label}.payment_method: credit must use null`);
  } else if (payment !== "efectivo" && payment !== "transferencia" && payment !== "otro") {
    throw new Error(`${label}.payment_method: explicit payment method required`);
  }
  const person = normalizedText(item.person, `${label}.person`, 200, true);
  if ((parsedKind === "credit" || parsedKind === "payment") && person === null) throw new Error(`${label}.person: credit and payment require a person`);
  return {
    type: "record_financial",
    proposal_id: uuid(item.proposal_id, `${label}.proposal_id`),
    kind: parsedKind,
    description: normalizedText(item.description, `${label}.description`, 500) as string,
    amount_clp: clp(item.amount_clp, `${label}.amount_clp`),
    person,
    payment_method: payment as PaymentMethodV2 | null,
  };
}

function requiredCapability(value: IntentKindV2): CapabilityV2 {
  return ({ sale: "record_sales", credit: "record_credit", payment: "record_payments", expense: "record_expenses" } as const)[value];
}

function parseBinding(value: unknown, label: string): MaterialBindingV2 {
  const item = record(value, label);
  exactKeys(item, ["space_id", "agent_assignment_id", "authorization", "operation"], label);
  const authorization = parseAuthorization(item.authorization, `${label}.authorization`);
  const operation = parseOperation(item.operation, `${label}.operation`);
  if (authorization.capability !== requiredCapability(operation.kind)) throw new Error(`${label}: capability is not the operation capability`);
  if (BigInt(operation.amount_clp) > BigInt(authorization.budget.max_command_clp)) throw new Error(`${label}: amount exceeds bound budget snapshot`);
  if (authorization.budget.executed_commands === authorization.budget.max_commands) throw new Error(`${label}: bound budget snapshot is exhausted`);
  return {
    space_id: uuid(item.space_id, `${label}.space_id`),
    agent_assignment_id: uuid(item.agent_assignment_id, `${label}.agent_assignment_id`),
    authorization,
    operation,
  };
}

export function parseCommandV2(value: unknown): CommandV2 {
  const item = record(value, "command.v2");
  exactKeys(item, ["protocol_version", "canonicalization", "command_id", "idempotency_key", "binding", "confirmation", "command_digest"], "command.v2");
  const confirmation = record(item.confirmation, "command.v2.confirmation");
  exactKeys(confirmation, ["review_id", "reviewed_at"], "command.v2.confirmation");
  return {
    protocol_version: literal(item.protocol_version, COMMAND_V2, "command.v2.protocol_version"),
    canonicalization: literal(item.canonicalization, CANONICALIZATION_V2, "command.v2.canonicalization"),
    command_id: uuid(item.command_id, "command.v2.command_id"),
    idempotency_key: uuid(item.idempotency_key, "command.v2.idempotency_key"),
    binding: parseBinding(item.binding, "command.v2.binding"),
    confirmation: {
      review_id: uuid(confirmation.review_id, "command.v2.confirmation.review_id"),
      reviewed_at: timestamp(confirmation.reviewed_at, "command.v2.confirmation.reviewed_at"),
    },
    command_digest: digest(item.command_digest, "command.v2.command_digest"),
  };
}

export function commandDigestMaterial(command: CommandV2): Omit<CommandV2, "command_digest"> {
  const material: Partial<CommandV2> = { ...command };
  delete material.command_digest;
  return material as Omit<CommandV2, "command_digest">;
}

/** Pinned canonical JSON: NFC strings, no numbers, recursively sorted ASCII schema keys, compact UTF-8 JSON. */
export function canonicalJsonV2(value: Json): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJsonV2).join(",")}]`;
  const entries = Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJsonV2(child)}`).join(",")}}`;
}

export async function sha256V2(value: string): Promise<Sha256Digest> {
  const bytes = new TextEncoder().encode(value);
  const hashed = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return `sha256:${[...new Uint8Array(hashed)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export async function computeCommandDigestV2(command: CommandV2): Promise<Sha256Digest> {
  return sha256V2(canonicalJsonV2(commandDigestMaterial(command) as unknown as Json));
}

export async function verifyCommandV2(value: unknown): Promise<CommandV2> {
  const command = parseCommandV2(value);
  if (await computeCommandDigestV2(command) !== command.command_digest) throw new Error("command.v2.command_digest: digest mismatch");
  return command;
}

function parseAcceptedEvent(value: unknown, label: string): AcceptedEventV2 {
  const item = record(value, label);
  exactKeys(item, ["event_id", "sequence", "recorded_at", "server_confirmer_id", "command_id", "idempotency_key", "command_digest", "binding"], label);
  return {
    event_id: uuid(item.event_id, `${label}.event_id`),
    sequence: u64(item.sequence, `${label}.sequence`, true),
    recorded_at: timestamp(item.recorded_at, `${label}.recorded_at`),
    server_confirmer_id: uuid(item.server_confirmer_id, `${label}.server_confirmer_id`),
    command_id: uuid(item.command_id, `${label}.command_id`),
    idempotency_key: uuid(item.idempotency_key, `${label}.idempotency_key`),
    command_digest: digest(item.command_digest, `${label}.command_digest`),
    binding: parseBinding(item.binding, `${label}.binding`),
  };
}

function parseReceipt(value: unknown, label: string): ReceiptV2 {
  const item = record(value, label);
  exactKeys(item, ["receipt_id", "event_id", "sequence", "recorded_at", "server_confirmer_id", "command_id", "idempotency_key", "command_digest", "binding"], label);
  return {
    receipt_id: uuid(item.receipt_id, `${label}.receipt_id`),
    event_id: uuid(item.event_id, `${label}.event_id`),
    sequence: u64(item.sequence, `${label}.sequence`, true),
    recorded_at: timestamp(item.recorded_at, `${label}.recorded_at`),
    server_confirmer_id: uuid(item.server_confirmer_id, `${label}.server_confirmer_id`),
    command_id: uuid(item.command_id, `${label}.command_id`),
    idempotency_key: uuid(item.idempotency_key, `${label}.idempotency_key`),
    command_digest: digest(item.command_digest, `${label}.command_digest`),
    binding: parseBinding(item.binding, `${label}.binding`),
  };
}

function sameJson(left: unknown, right: unknown): boolean {
  return canonicalJsonV2(left as Json) === canonicalJsonV2(right as Json);
}

export function parseAckV2(value: unknown, command?: CommandV2): AckV2 {
  const item = record(value, "ack.v2");
  exactKeys(item, ["protocol_version", "command_protocol_version", "canonicalization", "command_id", "idempotency_key", "command_digest", "binding", "server_confirmer_id", "accepted_event", "receipt"], "ack.v2");
  const ack: AckV2 = {
    protocol_version: literal(item.protocol_version, ACK_V2, "ack.v2.protocol_version"),
    command_protocol_version: literal(item.command_protocol_version, COMMAND_V2, "ack.v2.command_protocol_version"),
    canonicalization: literal(item.canonicalization, CANONICALIZATION_V2, "ack.v2.canonicalization"),
    command_id: uuid(item.command_id, "ack.v2.command_id"),
    idempotency_key: uuid(item.idempotency_key, "ack.v2.idempotency_key"),
    command_digest: digest(item.command_digest, "ack.v2.command_digest"),
    binding: parseBinding(item.binding, "ack.v2.binding"),
    server_confirmer_id: uuid(item.server_confirmer_id, "ack.v2.server_confirmer_id"),
    accepted_event: parseAcceptedEvent(item.accepted_event, "ack.v2.accepted_event"),
    receipt: parseReceipt(item.receipt, "ack.v2.receipt"),
  };
  const linked = [ack.accepted_event, ack.receipt];
  if (linked.some((part) => part.command_id !== ack.command_id || part.idempotency_key !== ack.idempotency_key
    || part.command_digest !== ack.command_digest || part.server_confirmer_id !== ack.server_confirmer_id
    || !sameJson(part.binding, ack.binding))) throw new Error("ack.v2: event or receipt is not materially bound");
  if (ack.receipt.event_id !== ack.accepted_event.event_id || ack.receipt.sequence !== ack.accepted_event.sequence
    || ack.receipt.recorded_at !== ack.accepted_event.recorded_at) throw new Error("ack.v2: receipt does not identify the accepted event");
  if (command && (ack.command_id !== command.command_id || ack.idempotency_key !== command.idempotency_key
    || ack.command_digest !== command.command_digest || !sameJson(ack.binding, command.binding))) throw new Error("ack.v2: ACK belongs to another command");
  return ack;
}

export function parseErrorV2(value: unknown): ErrorV2 {
  const item = record(value, "error.v2");
  exactKeys(item, ["protocol_version", "request_protocol_version", "command_id", "idempotency_key", "code", "retryable", "message"], "error.v2");
  literal(item.protocol_version, ERROR_V2, "error.v2.protocol_version");
  if (item.request_protocol_version !== null && typeof item.request_protocol_version !== "string") throw new Error("error.v2.request_protocol_version: expected string or null");
  const code = item.code as ErrorCodeV2;
  if (!Object.hasOwn(ERROR_RETRYABILITY, code)) throw new Error("error.v2.code: unknown stable code");
  if (item.retryable !== ERROR_RETRYABILITY[code]) throw new Error("error.v2.retryable: contradicts stable code");
  return {
    protocol_version: ERROR_V2,
    request_protocol_version: item.request_protocol_version as string | null,
    command_id: item.command_id === null ? null : uuid(item.command_id, "error.v2.command_id"),
    idempotency_key: item.idempotency_key === null ? null : uuid(item.idempotency_key, "error.v2.idempotency_key"),
    code,
    retryable: item.retryable as boolean,
    message: normalizedText(item.message, "error.v2.message", 500) as string,
  };
}

function parseReconcileEntries(value: unknown, label: string): ReconcileEntryV2[] {
  if (!Array.isArray(value)) throw new Error(`${label}: expected array`);
  let previous = 0n;
  const events = new Set<string>();
  const commands = new Set<string>();
  return value.map((candidate, index) => {
    const item = record(candidate, `${label}[${index}]`);
    exactKeys(item, ["sequence", "event_id", "command_id", "command_digest"], `${label}[${index}]`);
    const entry = {
      sequence: u64(item.sequence, `${label}[${index}].sequence`, true),
      event_id: uuid(item.event_id, `${label}[${index}].event_id`),
      command_id: uuid(item.command_id, `${label}[${index}].command_id`),
      command_digest: digest(item.command_digest, `${label}[${index}].command_digest`),
    };
    if (BigInt(entry.sequence) <= previous || events.has(entry.event_id) || commands.has(entry.command_id)) throw new Error(`${label}: sequence and IDs must be unique and increasing`);
    previous = BigInt(entry.sequence);
    events.add(entry.event_id);
    commands.add(entry.command_id);
    return entry;
  });
}

export function parseReconciliationRequestV2(value: unknown): ReconciliationRequestV2 {
  const item = record(value, "reconciliation-request.v2");
  exactKeys(item, ["protocol_version", "space_id", "accepted"], "reconciliation-request.v2");
  return {
    protocol_version: literal(item.protocol_version, RECONCILIATION_REQUEST_V2, "reconciliation-request.v2.protocol_version"),
    space_id: uuid(item.space_id, "reconciliation-request.v2.space_id"),
    accepted: parseReconcileEntries(item.accepted, "reconciliation-request.v2.accepted"),
  };
}

export function parseReconciliationV2(value: unknown): ReconciliationV2 {
  const item = record(value, "reconciliation.v2");
  exactKeys(item, ["protocol_version", "space_id", "status", "remote_sequence", "missing_on_client", "unknown_to_server"], "reconciliation.v2");
  if (item.status !== "in_sync" && item.status !== "diverged") throw new Error("reconciliation.v2.status: invalid status");
  const result: ReconciliationV2 = {
    protocol_version: literal(item.protocol_version, RECONCILIATION_V2, "reconciliation.v2.protocol_version"),
    space_id: uuid(item.space_id, "reconciliation.v2.space_id"),
    status: item.status,
    remote_sequence: u64(item.remote_sequence, "reconciliation.v2.remote_sequence"),
    missing_on_client: parseReconcileEntries(item.missing_on_client, "reconciliation.v2.missing_on_client"),
    unknown_to_server: parseReconcileEntries(item.unknown_to_server, "reconciliation.v2.unknown_to_server"),
  };
  if ((result.missing_on_client.length === 0 && result.unknown_to_server.length === 0) !== (result.status === "in_sync")) {
    throw new Error("reconciliation.v2: status contradicts differences");
  }
  return result;
}

export function parseChangePageV2(value: unknown): ChangePageV2 {
  const item = record(value, "change-page.v2");
  exactKeys(item, ["protocol_version", "space_id", "from_sequence", "next_cursor", "has_more", "changes"], "change-page.v2");
  if (!Array.isArray(item.changes) || typeof item.has_more !== "boolean" || (item.next_cursor !== null && typeof item.next_cursor !== "string")) throw new Error("change-page.v2: invalid page controls");
  let previous = BigInt(u64(item.from_sequence, "change-page.v2.from_sequence"));
  const changes = item.changes.map((candidate, index) => {
    const change = record(candidate, `change-page.v2.changes[${index}]`);
    exactKeys(change, ["change_type", "sequence", "event", "receipt"], `change-page.v2.changes[${index}]`);
    literal(change.change_type, "financial_accepted", `change-page.v2.changes[${index}].change_type`);
    const sequence = u64(change.sequence, `change-page.v2.changes[${index}].sequence`, true);
    const event = parseAcceptedEvent(change.event, `change-page.v2.changes[${index}].event`);
    const receipt = parseReceipt(change.receipt, `change-page.v2.changes[${index}].receipt`);
    if (BigInt(sequence) <= previous || event.sequence !== sequence || receipt.sequence !== sequence || receipt.event_id !== event.event_id) throw new Error("change-page.v2: non-increasing or unbound change");
    previous = BigInt(sequence);
    return { change_type: "financial_accepted" as const, sequence, event, receipt };
  });
  if (item.has_more !== (item.next_cursor !== null)) throw new Error("change-page.v2: cursor contradicts has_more");
  return {
    protocol_version: literal(item.protocol_version, CHANGE_PAGE_V2, "change-page.v2.protocol_version"),
    space_id: uuid(item.space_id, "change-page.v2.space_id"),
    from_sequence: item.from_sequence as string,
    next_cursor: item.next_cursor as string | null,
    has_more: item.has_more,
    changes,
  };
}

export function parseExportManifestV2(value: unknown): ExportManifestV2 {
  const item = record(value, "export-manifest.v2");
  exactKeys(item, ["protocol_version", "canonicalization", "export_id", "account_id", "space_id", "created_at", "contract_version", "schema_version", "sequence_start", "sequence_end", "next_sequence", "total_records", "files", "root_digest"], "export-manifest.v2");
  if (!Array.isArray(item.files)) throw new Error("export-manifest.v2.files: expected array");
  let previous = "";
  let counted = 0n;
  const files = item.files.map((candidate, index) => {
    const file = record(candidate, `export-manifest.v2.files[${index}]`);
    exactKeys(file, ["path", "media_type", "bytes", "records", "sha256"], `export-manifest.v2.files[${index}]`);
    if (typeof file.path !== "string" || !/^[a-z0-9][a-z0-9._/-]*$/u.test(file.path) || file.path.startsWith("/") || file.path.split("/").some((part) => part.length === 0 || part === "." || part === "..") || file.path <= previous) throw new Error("export-manifest.v2.files: paths must be safe, unique, and sorted");
    if (typeof file.media_type !== "string" || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/u.test(file.media_type)) throw new Error("export-manifest.v2.files: invalid media type");
    previous = file.path;
    const records = u64(file.records, `export-manifest.v2.files[${index}].records`);
    counted += BigInt(records);
    return { path: file.path, media_type: file.media_type, bytes: u64(file.bytes, `export-manifest.v2.files[${index}].bytes`), records, sha256: digest(file.sha256, `export-manifest.v2.files[${index}].sha256`) };
  });
  const sequenceStart = u64(item.sequence_start, "export-manifest.v2.sequence_start");
  const sequenceEnd = u64(item.sequence_end, "export-manifest.v2.sequence_end");
  const nextSequence = u64(item.next_sequence, "export-manifest.v2.next_sequence", true);
  if ((sequenceStart === "0") !== (sequenceEnd === "0") || BigInt(sequenceStart) > BigInt(sequenceEnd) || BigInt(sequenceEnd) + 1n !== BigInt(nextSequence)) throw new Error("export-manifest.v2: invalid sequence boundaries");
  const totalRecords = u64(item.total_records, "export-manifest.v2.total_records");
  if (counted !== BigInt(totalRecords)) throw new Error("export-manifest.v2.total_records: does not equal file record counts");
  return {
    protocol_version: literal(item.protocol_version, EXPORT_MANIFEST_V2, "export-manifest.v2.protocol_version"),
    canonicalization: literal(item.canonicalization, CANONICALIZATION_V2, "export-manifest.v2.canonicalization"),
    export_id: uuid(item.export_id, "export-manifest.v2.export_id"),
    account_id: uuid(item.account_id, "export-manifest.v2.account_id"),
    space_id: uuid(item.space_id, "export-manifest.v2.space_id"),
    created_at: timestamp(item.created_at, "export-manifest.v2.created_at"),
    contract_version: literal(item.contract_version, COMMAND_V2, "export-manifest.v2.contract_version"),
    schema_version: literal(item.schema_version, PERSISTENCE_SCHEMA_V1, "export-manifest.v2.schema_version"),
    sequence_start: sequenceStart,
    sequence_end: sequenceEnd,
    next_sequence: nextSequence,
    total_records: totalRecords,
    files,
    root_digest: digest(item.root_digest, "export-manifest.v2.root_digest"),
  };
}

export function parseBackupBundleV2(value: unknown): BackupBundleV2 {
  const item = record(value, "backup-bundle.v2");
  exactKeys(item, ["protocol_version", "manifest", "files"], "backup-bundle.v2");
  if (!Array.isArray(item.files)) throw new Error("backup-bundle.v2.files: expected array");
  const manifest = parseExportManifestV2(item.manifest);
  const files = item.files.map((candidate, index) => {
    const file = record(candidate, `backup-bundle.v2.files[${index}]`);
    exactKeys(file, ["path", "content"], `backup-bundle.v2.files[${index}]`);
    if (typeof file.path !== "string" || typeof file.content !== "string") throw new Error("backup-bundle.v2.files: invalid entry");
    const inventory = manifest.files[index];
    if (!inventory || inventory.path !== file.path) throw new Error("backup-bundle.v2.files: file inventory order or path mismatch");
    if ((file.content.length > 0 && !file.content.endsWith("\n")) || file.content.includes("\r") || file.content.split("\n").slice(0, -1).some((line) => line.length === 0)) throw new Error("backup-bundle.v2.files: files must be canonical LF-delimited records");
    return { path: file.path, content: file.content };
  });
  if (files.length !== manifest.files.length) throw new Error("backup-bundle.v2.files: file inventory length mismatch");
  return { protocol_version: literal(item.protocol_version, BACKUP_BUNDLE_V2, "backup-bundle.v2.protocol_version"), manifest, files };
}

export async function verifyBackupBundleV2(value: unknown): Promise<BackupBundleV2> {
  const bundle = parseBackupBundleV2(value);
  for (let index = 0; index < bundle.files.length; index += 1) {
    const file = bundle.files[index];
    const inventory = bundle.manifest.files[index];
    const bytes = new TextEncoder().encode(file.content).byteLength.toString();
    const records = file.content.length === 0 ? "0" : file.content.slice(0, -1).split("\n").length.toString();
    if (bytes !== inventory.bytes || records !== inventory.records || await sha256V2(file.content) !== inventory.sha256) throw new Error("backup-bundle.v2.files: file length, record count, or digest mismatch");
  }
  const material = structuredClone(bundle) as unknown as { manifest: Record<string, unknown> };
  delete material.manifest.root_digest;
  if (await sha256V2(canonicalJsonV2(material as unknown as Json)) !== bundle.manifest.root_digest) throw new Error("backup-bundle.v2.root_digest: digest mismatch");
  return bundle;
}
