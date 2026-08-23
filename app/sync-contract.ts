export const ACK_VERSION = "rutbusiness.sync.ack.v1";
export const RECONCILE_VERSION = "rutbusiness.sync.reconcile.v1";
export const CONTROL_ACK_VERSION = "rutbusiness.agent-control.ack.v1";

export type IntentKind = "sale" | "credit" | "payment" | "expense";
export type PaymentMethod = "efectivo" | "transferencia" | "otro";

export type ConfirmedCommand = {
  idempotency_key: string;
  proposal: {
    id: string;
    space_id: string;
    agent_assignment_id: string;
    kind: IntentKind;
    description: string;
    amount: number;
    person: string | null;
    payment_method: PaymentMethod | null;
    risk: "amber";
  };
  confirmed_by: string;
};

export type DenialReceipt = {
  id: string;
  command_key: string;
  space_id: string;
  agent_assignment_id: string;
  reason: "missing_capability" | "command_amount_exceeded" | "command_budget_exhausted";
  message: string;
  required_capability: Capability;
  kind: IntentKind;
  amount: number;
  payment_method: PaymentMethod | null;
  max_command_clp: number | null;
  remaining_commands: number | null;
};

export type SyncAck = {
  protocol_version: typeof ACK_VERSION;
  space_id: string;
  idempotency_key: string;
  accepted_event: {
    id: string;
    sequence: number;
    space_id: string;
    agent_assignment_id: string;
    kind: IntentKind;
    amount: number;
    description: string;
    person: string | null;
    payment_method: PaymentMethod | null;
    command_key: string;
  };
  receipt: {
    id: string;
    command_key: string;
    space_id: string;
    agent_assignment_id: string;
    ledger_event_id: string;
    kind: IntentKind;
    amount: number;
    payment_method: PaymentMethod | null;
  };
};

export type Capability = "record_sales" | "record_credit" | "record_payments" | "record_expenses";
export type AgentPolicy = {
  space_id: string;
  id: string;
  display_name: string;
  capabilities: Capability[];
  budget: { max_command_clp: number; max_commands: number };
  executed_commands: number;
};
export type AgentControlCommand = {
  idempotency_key: string;
  space_id: string;
  agent_assignment_id: string;
  confirmed_by: string;
  display_name: string;
  capabilities: Capability[];
  budget: { max_command_clp: number; max_commands: number };
};
export type AgentControlAck = {
  protocol_version: typeof CONTROL_ACK_VERSION;
  space_id: string;
  agent_assignment_id: string;
  idempotency_key: string;
  assignment: AgentPolicy;
  receipt: {
    id: string;
    command_key: string;
    space_id: string;
    agent_assignment_id: string;
    granted: Capability[];
    revoked: Capability[];
    budget: { max_command_clp: number; max_commands: number };
    message: string;
  };
};
export type FinancialOutboxItem = {
  kind?: "financial";
  id: string;
  spaceId: string;
  assignmentId?: string;
  command: ConfirmedCommand;
  queuedAt: string;
  /** Required only for the reserved local synthetic scope; never serialized onto the wire. */
  demoGeneration?: number;
  /** Assigned transactionally by local-store; callers never choose ledger order. */
  enqueueOrdinal?: number;
};
export type AgentControlOutboxItem = {
  kind: "agent_control";
  id: string;
  spaceId: string;
  assignmentId: string;
  command: AgentControlCommand;
  queuedAt: string;
  /** Required only for the reserved local synthetic scope; never serialized onto the wire. */
  demoGeneration?: number;
  /** Assigned transactionally by local-store; callers never choose ledger order. */
  enqueueOrdinal?: number;
};
export type OutboxItem = FinancialOutboxItem | AgentControlOutboxItem;

export type ReconcileEntry = {
  idempotency_key: string;
  event_id: string;
  sequence: number;
  agent_assignment_id: string;
  kind: IntentKind;
  amount: number;
  payment_method: PaymentMethod | null;
};
export type Reconciliation = {
  protocol_version: typeof RECONCILE_VERSION;
  space_id: string;
  status: "in_sync" | "diverged";
  remote_sequence: number;
  missing_on_client: ReconcileEntry[];
  unknown_to_server: ReconcileEntry[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}

function isIntentKind(value: unknown): value is IntentKind {
  return value === "sale" || value === "credit" || value === "payment" || value === "expense";
}

function hasValidPaymentMethod(kind: IntentKind, value: unknown): value is PaymentMethod | null {
  if (kind === "credit") return value === null;
  return value === "efectivo" || value === "transferencia" || value === "otro";
}

/** An ACK is authority to remove exactly one item, so every binding is checked. */
export function validateAck(item: FinancialOutboxItem, value: unknown): SyncAck {
  if (!isRecord(value) || value.protocol_version !== ACK_VERSION) throw new Error("ACK sin versión compatible");
  const event = value.accepted_event;
  const receipt = value.receipt;
  const command = item.command;
  if (
    !isIntentKind(command.proposal.kind)
    || !Number.isSafeInteger(command.proposal.amount)
    || command.proposal.amount <= 0
    || !hasValidPaymentMethod(command.proposal.kind, command.proposal.payment_method)
  ) throw new Error("El comando local tiene un monto, tipo o medio inválido");
  if (value.space_id !== item.spaceId || value.idempotency_key !== item.id) throw new Error("ACK no corresponde al registro en cola");
  if (!isRecord(event) || !isRecord(receipt)) throw new Error("ACK incompleto");
  if (
    !isUuid(event.id)
    || !Number.isSafeInteger(event.sequence)
    || Number(event.sequence) <= 0
    || event.space_id !== item.spaceId
    || event.agent_assignment_id !== command.proposal.agent_assignment_id
    || event.command_key !== item.id
    || event.kind !== command.proposal.kind
    || !Number.isSafeInteger(event.amount)
    || Number(event.amount) <= 0
    || event.amount !== command.proposal.amount
    || event.description !== command.proposal.description
    || event.person !== command.proposal.person
    || event.payment_method !== command.proposal.payment_method
    || !hasValidPaymentMethod(command.proposal.kind, event.payment_method)
  ) throw new Error("El evento aceptado no coincide con el registro local");
  if (
    !isUuid(receipt.id)
    || receipt.space_id !== item.spaceId
    || receipt.agent_assignment_id !== command.proposal.agent_assignment_id
    || receipt.command_key !== item.id
    || receipt.ledger_event_id !== event.id
    || receipt.kind !== command.proposal.kind
    || receipt.amount !== command.proposal.amount
    || receipt.payment_method !== command.proposal.payment_method
    || !hasValidPaymentMethod(command.proposal.kind, receipt.payment_method)
  ) throw new Error("El recibo remoto no coincide con el evento aceptado");
  return value as SyncAck;
}

export function validateDenialReceipt(item: FinancialOutboxItem, value: unknown): DenialReceipt {
  if (!isRecord(value) || !isUuid(value.id) || !isUuid(value.command_key)) throw new Error("Recibo de rechazo incompleto");
  const proposal = item.command.proposal;
  if (
    !isIntentKind(proposal.kind) || !Number.isSafeInteger(proposal.amount) || proposal.amount <= 0
    || !hasValidPaymentMethod(proposal.kind, proposal.payment_method)
  ) throw new Error("El comando local tiene un monto, tipo o medio inválido");
  const reasons = ["missing_capability", "command_amount_exceeded", "command_budget_exhausted"];
  if (
    value.command_key !== item.id || value.space_id !== item.spaceId
    || value.agent_assignment_id !== item.command.proposal.agent_assignment_id
    || !reasons.includes(String(value.reason)) || typeof value.message !== "string"
    || value.required_capability !== requiredCapability(item.command.proposal.kind)
    || value.kind !== item.command.proposal.kind || value.amount !== item.command.proposal.amount
    || value.payment_method !== item.command.proposal.payment_method
    || !hasValidPaymentMethod(item.command.proposal.kind, value.payment_method)
    || (value.max_command_clp !== null && !Number.isSafeInteger(value.max_command_clp))
    || (value.remaining_commands !== null && !Number.isSafeInteger(value.remaining_commands))
  ) throw new Error("El recibo de rechazo corresponde a otro comando, agente o espacio");
  return value as DenialReceipt;
}

function requiredCapability(kind: IntentKind): Capability {
  return ({ sale: "record_sales", credit: "record_credit", payment: "record_payments", expense: "record_expenses" } as const)[kind];
}

export function validateControlAck(item: AgentControlOutboxItem, value: unknown): AgentControlAck {
  if (!isRecord(value) || value.protocol_version !== CONTROL_ACK_VERSION) throw new Error("Confirmación de control sin versión compatible");
  const assignment = value.assignment;
  const receipt = value.receipt;
  const command = item.command;
  if (value.space_id !== item.spaceId || value.agent_assignment_id !== item.assignmentId || value.idempotency_key !== item.id) {
    throw new Error("La confirmación de control corresponde a otro agente o espacio");
  }
  if (!isRecord(assignment) || !isRecord(receipt) || !isRecord(assignment.budget) || !isRecord(receipt.budget)) throw new Error("Confirmación de control incompleta");
  if (
    assignment.space_id !== item.spaceId || assignment.id !== item.assignmentId
    || assignment.display_name !== command.display_name
    || !Array.isArray(assignment.capabilities)
    || JSON.stringify([...assignment.capabilities].sort()) !== JSON.stringify([...command.capabilities].sort())
    || assignment.budget.max_command_clp !== command.budget.max_command_clp
    || assignment.budget.max_commands !== command.budget.max_commands
    || receipt.command_key !== item.id || receipt.space_id !== item.spaceId
    || receipt.agent_assignment_id !== item.assignmentId || !isUuid(receipt.id)
    || receipt.budget.max_command_clp !== command.budget.max_command_clp
    || receipt.budget.max_commands !== command.budget.max_commands
    || !Array.isArray(receipt.granted) || !Array.isArray(receipt.revoked)
  ) throw new Error("La política aplicada no coincide con la confirmación humana");
  return value as AgentControlAck;
}

function validateReconcileEntries(value: unknown, label: string): ReconcileEntry[] {
  if (!Array.isArray(value)) throw new Error(`${label} no es una lista`);
  const keys = new Set<string>();
  const events = new Set<string>();
  const sequences = new Set<number>();
  let previousSequence = 0;
  for (const candidate of value) {
    if (!isRecord(candidate)
      || !isUuid(candidate.idempotency_key)
      || !isUuid(candidate.event_id)
      || !Number.isSafeInteger(candidate.sequence)
      || Number(candidate.sequence) <= 0
      || !isUuid(candidate.agent_assignment_id)
      || !isIntentKind(candidate.kind)
      || !Number.isSafeInteger(candidate.amount)
      || Number(candidate.amount) <= 0
      || !hasValidPaymentMethod(candidate.kind, candidate.payment_method)) {
      throw new Error(`${label} contiene una entrada estructural o económica inválida`);
    }
    const sequence = Number(candidate.sequence);
    if (sequence <= previousSequence) throw new Error(`${label} no respeta la secuencia del ledger`);
    if (keys.has(candidate.idempotency_key) || events.has(candidate.event_id) || sequences.has(sequence)) {
      throw new Error(`${label} contiene duplicados`);
    }
    keys.add(candidate.idempotency_key);
    events.add(candidate.event_id);
    sequences.add(sequence);
    previousSequence = sequence;
  }
  return value as ReconcileEntry[];
}

function reconcileEntryKey(entry: ReconcileEntry): string {
  return [
    entry.idempotency_key,
    entry.event_id,
    entry.sequence,
    entry.agent_assignment_id,
    entry.kind,
    entry.amount,
    entry.payment_method ?? "null",
  ].join("|");
}

/** Validates a read-only reconciliation report without applying any remote fact. */
export function validateReconciliation(spaceId: string, acceptedValue: unknown, value: unknown): Reconciliation {
  const accepted = validateReconcileEntries(acceptedValue, "La secuencia local");
  if (!isRecord(value)
    || value.protocol_version !== RECONCILE_VERSION
    || value.space_id !== spaceId
    || (value.status !== "in_sync" && value.status !== "diverged")
    || !Number.isSafeInteger(value.remote_sequence)
    || Number(value.remote_sequence) < 0) throw new Error("Respuesta de conciliación inválida o para otro espacio");

  const missing = validateReconcileEntries(value.missing_on_client, "Faltantes remotos");
  const unknown = validateReconcileEntries(value.unknown_to_server, "Registros desconocidos");
  const acceptedEntries = new Set(accepted.map(reconcileEntryKey));
  const unknownEntries = new Set(unknown.map(reconcileEntryKey));
  if (unknown.some((entry) => !acceptedEntries.has(reconcileEntryKey(entry)))) {
    throw new Error("La conciliación declaró desconocido un registro que el cliente no envió");
  }
  if (missing.some((entry) => acceptedEntries.has(reconcileEntryKey(entry)) || entry.sequence > Number(value.remote_sequence))) {
    throw new Error("La conciliación contiene faltantes inconsistentes");
  }
  if (accepted.some((entry) => {
    const conflictsAtSequence = missing.some((remote) => remote.sequence === entry.sequence && reconcileEntryKey(remote) !== reconcileEntryKey(entry));
    return (entry.sequence > Number(value.remote_sequence) || conflictsAtSequence) && !unknownEntries.has(reconcileEntryKey(entry));
  })) {
    throw new Error("La conciliación omitió un registro local desconocido");
  }

  if (value.status === "in_sync") {
    const contiguous = accepted.every((entry, index) => entry.sequence === index + 1);
    if (missing.length > 0 || unknown.length > 0 || !contiguous || accepted.length !== value.remote_sequence) {
      throw new Error("La conciliación en_sync contradice sus secuencias");
    }
  } else if (missing.length === 0 && unknown.length === 0) {
    throw new Error("La conciliación divergente no explicó ninguna diferencia");
  }
  return value as Reconciliation;
}

export type TimedJsonResponse = { response: Response; body: unknown };

/** Bounds both response headers and body parsing, even when a test double ignores AbortSignal. */
export async function fetchJsonWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit,
  timeoutMs: number,
  fetcher: typeof fetch = fetch,
): Promise<TimedJsonResponse> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const operation = (async () => {
    const response = await fetcher(input, { ...init, signal: controller.signal });
    const body: unknown = await response.json().catch(() => null);
    return { response, body };
  })();
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      controller.abort();
      reject(new Error("Tiempo de espera agotado al contactar el servidor"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

export type SyncOutcome = {
  confirmedFinancial: number;
  confirmedControls: number;
  deniedFinancial: number;
  pending: number;
  failed: number;
  reconciliationDiverged: boolean;
  reconciliationFailed: boolean;
};

export const SYNC_OFFLINE_NOTICE =
  "Sin internet. Puedes seguir trabajando; cada carga quedará en cola.";
export const SYNC_NETWORK_FAILURE =
  "No hay conexión con el servidor. Tus registros siguen en este dispositivo y se subirán cuando vuelva internet.";
export const SYNC_TIMEOUT_NOTICE =
  "El servidor tardó demasiado. Tus registros siguen en este dispositivo; se reintentará cuando haya conexión.";
export const SYNC_HTTP_FAILURE =
  "El servidor no pudo confirmar este cambio. Queda en la cola local.";

const SYNC_NETWORK_LEAK = /Failed to fetch|NetworkError|Load failed|Network request failed|ERR_INTERNET|ERR_NAME_NOT_RESOLVED|TypeError|fetch failed/i;
const SYNC_TECHNICAL = /https?:\/\/|localhost|127\.0\.0\.1|os error|fetch|NEXT_PUBLIC|undefined|null/i;

/** Shop Spanish for a failed drain, never a raw fetch dump or an HTTP status. */
export function describeSyncNetworkError(error: unknown): string {
  const raw = error instanceof Error ? error.message.trim() : "";
  if (error instanceof Error && error.name === "AbortError") return SYNC_TIMEOUT_NOTICE;
  if (!raw) return SYNC_NETWORK_FAILURE;
  if (/tiempo de espera|timeout/i.test(raw)) return SYNC_TIMEOUT_NOTICE;
  if (SYNC_NETWORK_LEAK.test(raw)) return SYNC_NETWORK_FAILURE;
  if (/^HTTP \d{3}\b/.test(raw) || SYNC_TECHNICAL.test(raw) || /^\d{3}\b/.test(raw)) return SYNC_HTTP_FAILURE;
  return raw;
}

/** Keep a Spanish API detail when it is already written for the person. */
export function describeSyncHttpFailure(body: unknown): string {
  const detail = body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string"
    ? (body as { error: string }).error.trim()
    : "";
  if (detail && !SYNC_TECHNICAL.test(detail) && !/\b\d{3}\b/.test(detail)) return detail;
  return SYNC_HTTP_FAILURE;
}

/** Keeps mixed-result notices factual: successes never hide durable pending work. */
export function describeSyncOutcome(outcome: SyncOutcome): string {
  const confirmed = outcome.confirmedFinancial + outcome.confirmedControls;
  const facts: string[] = [];
  if (confirmed > 0) facts.push(`${confirmed} cambio${confirmed === 1 ? "" : "s"} confirmado${confirmed === 1 ? "" : "s"} por el servidor`);
  if (outcome.deniedFinancial > 0) {
    facts.push(outcome.deniedFinancial === 1
      ? "1 movimiento no se aceptó; no es un fallo de envío"
      : `${outcome.deniedFinancial} movimientos no se aceptaron; no es un fallo de envío`);
  }
  facts.push(outcome.pending > 0
    ? `${outcome.pending} cambio${outcome.pending === 1 ? " sigue" : "s siguen"} en la cola local`
    : "no quedan cambios en la cola local");
  if (outcome.reconciliationDiverged) facts.push("la conciliación detectó divergencia y no mezcló dinero");
  if (outcome.reconciliationFailed) facts.push("la conciliación no pudo completarse");
  if (outcome.failed > 0) facts.push("la carga se detuvo en el primer error para conservar el orden");
  return facts.join(" · ");
}

export type DrainDependencies = {
  send(item: FinancialOutboxItem): Promise<unknown>;
  acknowledge(item: FinancialOutboxItem, ack: SyncAck): Promise<unknown>;
  fail(item: FinancialOutboxItem, message: string): Promise<unknown>;
};

export async function drainOutbox(items: FinancialOutboxItem[], dependencies: DrainDependencies): Promise<{ confirmed: number; failed: number; pending: number }> {
  let confirmed = 0;
  let failed = 0;
  const ordered = items.slice().sort((left, right) => Number(left.enqueueOrdinal ?? 0) - Number(right.enqueueOrdinal ?? 0));
  for (const item of ordered) {
    try {
      const response = await dependencies.send(item);
      const ack = validateAck(item, response);
      await dependencies.acknowledge(item, ack);
      confirmed += 1;
    } catch (error) {
      failed += 1;
      const message = error instanceof Error ? error.message : "Error de sincronización desconocido";
      try {
        await dependencies.fail(item, message);
      } catch {
        // Failure reporting is best-effort. The durable item remains the source of truth.
      }
      break;
    }
  }
  return { confirmed, failed, pending: ordered.length - confirmed };
}
