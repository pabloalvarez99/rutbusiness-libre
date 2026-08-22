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
};
export type AgentControlOutboxItem = {
  kind: "agent_control";
  id: string;
  spaceId: string;
  assignmentId: string;
  command: AgentControlCommand;
  queuedAt: string;
};
export type OutboxItem = FinancialOutboxItem | AgentControlOutboxItem;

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
    || event.amount <= 0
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

export type DrainDependencies = {
  send(item: FinancialOutboxItem): Promise<unknown>;
  acknowledge(item: FinancialOutboxItem, ack: SyncAck): Promise<void>;
  fail(item: FinancialOutboxItem, message: string): Promise<void>;
};

export async function drainOutbox(items: FinancialOutboxItem[], dependencies: DrainDependencies): Promise<{ confirmed: number; failed: number }> {
  let confirmed = 0;
  let failed = 0;
  for (const item of items) {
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
    }
  }
  return { confirmed, failed };
}
