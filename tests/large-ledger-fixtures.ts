import type {
  AcceptedLedgerRecord,
  AuthorizedReportAgent,
  LocalReportFilters,
  LocalReportTotals,
  PendingLedgerRecord,
} from "../app/local-report.ts";
import type { BrowserActivity, BrowserPersistedState, LocalSpace } from "../app/local-backup.ts";
import type { IntentKind, OutboxItem, PaymentMethod } from "../app/sync-contract.ts";

export const LARGE_LEDGER_PROFILE = "0195f000-0000-7000-8000-00a100000201";
export const LARGE_LEDGER_SPACE: LocalSpace = {
  id: "0195f000-0000-7000-8000-00a100000001",
  name: "Feria sintética de escala",
  kind: "negocio",
};
export const LARGE_LEDGER_HIDDEN_SPACE = "0195f000-0000-7000-8000-00a100000002";
export const LARGE_LEDGER_AGENTS: AuthorizedReportAgent[] = [
  { id: "0195f000-0000-7000-8000-00a100000101", name: "Caja Ñandú" },
  { id: "0195f000-0000-7000-8000-00a100000102", name: "Cobranzas Zoë" },
  { id: "0195f000-0000-7000-8000-00a100000103", name: "Turno café" },
];
export const LARGE_LEDGER_HIDDEN_AGENT = "0195f000-0000-7000-8000-00a100000199";

/** Small covers kinds, identical timestamps, Unicode, a correction, grants, and pending FIFO. */
export const LARGE_LEDGER_SMALL_ACCEPTED = 24;
/** Representative interactive PWA history used for the measured 10k path. */
export const LARGE_LEDGER_TEN_K_ACCEPTED = 10_000;
/**
 * Domain stress above the interactive 10k path. 25k stays inside a few hundred
 * MiB and tens of seconds on the 8-core/24 GiB host; 50k doubled RSS without a
 * new user-visible interaction, so it is not a committed fixture.
 */
export const LARGE_LEDGER_STRESS_ACCEPTED = 25_000;
export const LARGE_LEDGER_PENDING = 8;
export const LARGE_LEDGER_HIDDEN = 5;

const DESCRIPTIONS = [
  "Tomates de Ñuñoa",
  "Café, azúcar y 東京",
  "Caja \"fuerte\"",
  "Línea uno\nlínea dos",
  "Zoë y José — abono",
  "Gasto feria sábado",
] as const;

function scaleUuid(bucket: string, index: number): string {
  return `0195f000-0000-7000-8000-${bucket}${index.toString(16).padStart(10, "0")}`;
}

export function largeLedgerKind(index: number): IntentKind {
  const slot = index % 20;
  if (slot < 10) return "sale";
  if (slot < 15) return "expense";
  if (slot < 18) return "credit";
  return "payment";
}

export function largeLedgerAmountClp(index: number): string {
  return String(1000 + (index % 97) * 100);
}

export function largeLedgerPayment(kind: IntentKind, index: number): PaymentMethod | null {
  if (kind === "credit") return null;
  return (["efectivo", "transferencia", "otro"] as const)[index % 3];
}

export function largeLedgerOccurredAt(index: number): string {
  const group = Math.floor(index / 10);
  return new Date(Date.UTC(2026, 0, 1, 12, 0, 0) + group * 60_000).toISOString();
}

export function largeLedgerFilters(patch: Partial<LocalReportFilters> = {}): LocalReportFilters {
  return {
    dateStart: "2025-01-01",
    dateEnd: "2027-12-31",
    timeZone: "UTC",
    paymentMethod: "all",
    eventType: "all",
    agentAssignmentId: null,
    ...patch,
  };
}

export function expectedLargeLedgerTotals(acceptedCount: number): LocalReportTotals {
  let income = BigInt(0);
  let outflow = BigInt(0);
  let credit = BigInt(0);
  for (let index = 0; index < acceptedCount; index += 1) {
    const amount = BigInt(largeLedgerAmountClp(index));
    const kind = largeLedgerKind(index);
    if (kind === "sale" || kind === "payment") income += amount;
    else if (kind === "expense") outflow += amount;
    else credit += amount;
  }
  return {
    incomeClp: income.toString(),
    outflowClp: outflow.toString(),
    netClp: (income - outflow).toString(),
    creditClp: credit.toString(),
  };
}

export function makeAcceptedScaleRecord(index: number): AcceptedLedgerRecord {
  const kind = largeLedgerKind(index);
  const occurredAt = largeLedgerOccurredAt(index);
  return {
    spaceId: LARGE_LEDGER_SPACE.id,
    eventId: scaleUuid("a2", index),
    receiptId: scaleUuid("a3", index),
    idempotencyKey: scaleUuid("a4", index),
    localActivityId: scaleUuid("a5", index),
    sequence: String(index + 1),
    occurredAt,
    acceptedAt: new Date(Date.parse(occurredAt) + 1000).toISOString(),
    agentAssignmentId: LARGE_LEDGER_AGENTS[index % LARGE_LEDGER_AGENTS.length].id,
    confirmerId: LARGE_LEDGER_PROFILE,
    kind,
    amountClp: largeLedgerAmountClp(index),
    paymentMethod: largeLedgerPayment(kind, index),
    description: DESCRIPTIONS[index % DESCRIPTIONS.length],
    person: kind === "credit" || kind === "payment" ? "Zoë Ñandú" : null,
    compensatesEventId: kind === "expense" && (index === 10 || (index >= 200 && index % 200 === 10))
      ? scaleUuid("a2", index - 10)
      : null,
    synthetic: true,
  };
}

export function makePendingScaleRecord(index: number): PendingLedgerRecord {
  const kind = largeLedgerKind(index);
  return {
    spaceId: LARGE_LEDGER_SPACE.id,
    idempotencyKey: scaleUuid("a6", index),
    localActivityId: scaleUuid("a7", index),
    enqueueOrdinal: String(index + 1),
    occurredAt: largeLedgerOccurredAt(10_000 + index),
    agentAssignmentId: LARGE_LEDGER_AGENTS[index % LARGE_LEDGER_AGENTS.length].id,
    kind,
    amountClp: largeLedgerAmountClp(index),
    paymentMethod: largeLedgerPayment(kind, index),
    description: `Pendiente ${DESCRIPTIONS[index % DESCRIPTIONS.length]}`,
    person: kind === "credit" || kind === "payment" ? "Iris" : null,
    status: index % 2 === 0 ? "queued" : "error",
    error: index % 2 === 0 ? null : "Sin red durante la carga local",
    synthetic: true,
  };
}

export function makeHiddenScaleRecord(index: number): AcceptedLedgerRecord {
  return {
    ...makeAcceptedScaleRecord(index),
    spaceId: LARGE_LEDGER_HIDDEN_SPACE,
    eventId: scaleUuid("b2", index),
    receiptId: scaleUuid("b3", index),
    idempotencyKey: scaleUuid("b4", index),
    localActivityId: scaleUuid("b5", index),
    sequence: String(90_000 + index),
    agentAssignmentId: LARGE_LEDGER_HIDDEN_AGENT,
    amountClp: "not-money",
    description: "PRIVATE AGENT MEMORY",
    synthetic: true,
  };
}

export function buildDomainScaleFixture(acceptedCount: number): {
  accepted: AcceptedLedgerRecord[];
  pending: PendingLedgerRecord[];
  hidden: AcceptedLedgerRecord[];
  shuffled: AcceptedLedgerRecord[];
} {
  const accepted = Array.from({ length: acceptedCount }, (_, index) => makeAcceptedScaleRecord(index));
  const pending = Array.from({ length: LARGE_LEDGER_PENDING }, (_, index) => makePendingScaleRecord(index));
  const hidden = Array.from({ length: LARGE_LEDGER_HIDDEN }, (_, index) => makeHiddenScaleRecord(index));
  const shuffled = accepted.slice().sort((left, right) => right.eventId.localeCompare(left.eventId));
  return { accepted, pending, hidden, shuffled };
}

export function activityFromAccepted(record: AcceptedLedgerRecord): BrowserActivity {
  const amount = Number(record.amountClp);
  const event = {
    id: record.eventId,
    sequence: Number(record.sequence),
    space_id: record.spaceId,
    agent_assignment_id: record.agentAssignmentId,
    kind: record.kind,
    amount,
    description: record.description,
    person: record.person,
    payment_method: record.paymentMethod,
    command_key: record.idempotencyKey,
  };
  const receipt = {
    id: record.receiptId,
    command_key: record.idempotencyKey,
    space_id: record.spaceId,
    agent_assignment_id: record.agentAssignmentId,
    ledger_event_id: record.eventId,
    kind: record.kind,
    amount,
    payment_method: record.paymentMethod,
  };
  return {
    id: record.localActivityId,
    spaceId: record.spaceId,
    agentAssignmentId: record.agentAssignmentId,
    kind: record.kind,
    description: record.description,
    amount: record.amountClp,
    amountClp: amount,
    person: record.person ?? "",
    paymentMethod: record.paymentMethod,
    createdAt: record.occurredAt,
    receipt: record.idempotencyKey,
    syncStatus: "confirmed",
    remoteEventId: record.eventId,
    remoteReceiptId: record.receiptId,
    remoteSequence: Number(record.sequence),
    remoteEvent: event,
    remoteReceipt: receipt,
  };
}

export function activityFromPending(record: PendingLedgerRecord): BrowserActivity {
  return {
    id: record.localActivityId,
    spaceId: record.spaceId,
    agentAssignmentId: record.agentAssignmentId,
    kind: record.kind,
    description: record.description,
    amount: record.amountClp,
    amountClp: Number(record.amountClp),
    person: record.person ?? "",
    paymentMethod: record.paymentMethod,
    createdAt: record.occurredAt,
    receipt: record.idempotencyKey,
    syncStatus: record.status,
    ...(record.error ? { syncError: record.error } : {}),
  };
}

export function outboxFromPending(record: PendingLedgerRecord): OutboxItem {
  return {
    kind: "financial",
    id: record.idempotencyKey,
    spaceId: record.spaceId,
    assignmentId: record.agentAssignmentId,
    queuedAt: record.occurredAt,
    enqueueOrdinal: Number(record.enqueueOrdinal),
    command: {
      idempotency_key: record.idempotencyKey,
      confirmed_by: LARGE_LEDGER_PROFILE,
      proposal: {
        id: record.localActivityId,
        space_id: record.spaceId,
        agent_assignment_id: record.agentAssignmentId,
        kind: record.kind,
        description: record.description,
        amount: Number(record.amountClp),
        person: record.person,
        payment_method: record.paymentMethod,
        risk: "amber",
      },
    },
  };
}

export function buildBrowserScaleFixture(acceptedCount: number, includePending = true): {
  state: BrowserPersistedState;
  outbox: OutboxItem[];
} {
  const domain = buildDomainScaleFixture(acceptedCount);
  const activities = [
    ...domain.accepted.map(activityFromAccepted),
    ...(includePending ? domain.pending.map(activityFromPending) : []),
  ];
  return {
    state: {
      activities,
      agents: LARGE_LEDGER_AGENTS.map((agent) => ({
        id: agent.id,
        name: agent.name,
        role: "Ventas y gastos",
        spaceId: LARGE_LEDGER_SPACE.id,
        capabilities: ["record_sales", "record_credit", "record_payments", "record_expenses"],
        maxCommandClp: 500_000,
        maxCommands: 100_000,
        syncStatus: "confirmed" as const,
      })),
      agentChanges: [],
      messages: {
        [`${LARGE_LEDGER_SPACE.id}:${LARGE_LEDGER_AGENTS[0].id}`]: [{
          id: "welcome-scale",
          from: "agent",
          authorName: LARGE_LEDGER_AGENTS[0].name,
          body: "Datos ficticios / demostración para medir un ledger grande.",
        }],
      },
    },
    outbox: includePending ? domain.pending.map(outboxFromPending) : [],
  };
}
