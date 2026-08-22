export const ACK_VERSION = "rutbusiness.sync.ack.v1";
export const RECONCILE_VERSION = "rutbusiness.sync.reconcile.v1";

export type IntentKind = "sale" | "credit" | "payment" | "expense";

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
    risk: "amber";
  };
  confirmed_by: string;
};

export type SyncAck = {
  protocol_version: typeof ACK_VERSION;
  space_id: string;
  idempotency_key: string;
  accepted_event: {
    id: string;
    sequence: number;
    space_id: string;
    kind: IntentKind;
    amount: number;
    description: string;
    person: string | null;
    command_key: string;
  };
  receipt: {
    id: string;
    command_key: string;
    space_id: string;
    ledger_event_id: string;
  };
};

export type OutboxItem = {
  id: string;
  spaceId: string;
  command: ConfirmedCommand;
  queuedAt: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}

/** An ACK is authority to remove exactly one item, so every binding is checked. */
export function validateAck(item: OutboxItem, value: unknown): SyncAck {
  if (!isRecord(value) || value.protocol_version !== ACK_VERSION) throw new Error("ACK sin versión compatible");
  const event = value.accepted_event;
  const receipt = value.receipt;
  const command = item.command;
  if (value.space_id !== item.spaceId || value.idempotency_key !== item.id) throw new Error("ACK no corresponde al registro en cola");
  if (!isRecord(event) || !isRecord(receipt)) throw new Error("ACK incompleto");
  if (
    !isUuid(event.id)
    || !Number.isSafeInteger(event.sequence)
    || Number(event.sequence) <= 0
    || event.space_id !== item.spaceId
    || event.command_key !== item.id
    || event.kind !== command.proposal.kind
    || event.amount !== command.proposal.amount
    || event.description !== command.proposal.description
    || event.person !== command.proposal.person
  ) throw new Error("El evento aceptado no coincide con el registro local");
  if (
    !isUuid(receipt.id)
    || receipt.space_id !== item.spaceId
    || receipt.command_key !== item.id
    || receipt.ledger_event_id !== event.id
  ) throw new Error("El recibo remoto no coincide con el evento aceptado");
  return value as SyncAck;
}

export type DrainDependencies = {
  send(item: OutboxItem): Promise<unknown>;
  acknowledge(item: OutboxItem, ack: SyncAck): Promise<void>;
  fail(item: OutboxItem, message: string): Promise<void>;
};

export async function drainOutbox(items: OutboxItem[], dependencies: DrainDependencies): Promise<{ confirmed: number; failed: number }> {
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
