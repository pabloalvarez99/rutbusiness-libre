import { validateAck } from "./sync-contract.ts";
import type {
  FinancialOutboxItem,
  IntentKind,
  OutboxItem,
  PaymentMethod,
} from "./sync-contract.ts";
import type {
  BrowserActivity,
  BrowserAgent,
  BrowserPersistedState,
} from "./local-backup.ts";

export const LOCAL_REPORT_VERSION = "rutbusiness.local-ledger-report.v1";
export const LOCAL_REPORT_MANIFEST_VERSION = "rutbusiness.local-ledger-report-manifest.v1";
export const LOCAL_REPORT_CSV_COLUMNS = Object.freeze([
  "report_version",
  "synthetic_data",
  "space_id",
  "sequence",
  "event_id",
  "receipt_id",
  "idempotency_key",
  "local_activity_id",
  "event_type",
  "movement",
  "amount_clp",
  "payment_method",
  "occurred_at",
  "accepted_at",
  "agent_assignment_id",
  "agent_name",
  "confirmer_id",
  "description",
  "person",
  "compensates_event_id",
] as const);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const POSITIVE_DECIMAL = /^[1-9][0-9]*$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const MAX_SAFE_CLP = BigInt("9007199254740991");
const MAX_U64 = BigInt("18446744073709551615");
const paymentOrder = ["efectivo", "transferencia", "otro", "sin_medio"] as const;
export const LOCAL_REPORT_BROWSER_BATCH_SIZE = 250;

export type ReportPaymentFilter = "all" | PaymentMethod | "sin_medio";
export type ReportEventFilter = "all" | IntentKind;
export type ReportMovement = "income" | "outflow" | "non_cash";

export type LocalReportFilters = {
  dateStart: string;
  dateEnd: string;
  timeZone: string;
  paymentMethod: ReportPaymentFilter;
  eventType: ReportEventFilter;
  agentAssignmentId: string | null;
};

export type AuthorizedReportAgent = {
  id: string;
  name: string;
};

/**
 * Strict report input projected from an accepted append-only event. The
 * browser v1 adapter below can populate acceptedAt and correction links only
 * when its active contract actually contains those facts.
 */
export type AcceptedLedgerRecord = {
  spaceId: string;
  eventId: string;
  receiptId: string;
  idempotencyKey: string;
  localActivityId: string;
  sequence: string;
  occurredAt: string;
  acceptedAt: string | null;
  agentAssignmentId: string;
  confirmerId: string | null;
  kind: IntentKind;
  amountClp: string;
  paymentMethod: PaymentMethod | null;
  description: string;
  person: string | null;
  compensatesEventId: string | null;
  synthetic: boolean;
};

export type PendingLedgerRecord = {
  spaceId: string;
  idempotencyKey: string;
  localActivityId: string;
  enqueueOrdinal: string;
  occurredAt: string;
  agentAssignmentId: string;
  kind: IntentKind;
  amountClp: string;
  paymentMethod: PaymentMethod | null;
  description: string;
  person: string | null;
  status: "queued" | "error";
  error: string | null;
  synthetic: boolean;
};

export type LocalReportRow = AcceptedLedgerRecord & {
  agentName: string;
  movement: ReportMovement;
  correctionTargetSequence: string | null;
  correctionTargetLocalActivityId: string | null;
};

export type LocalPendingReportRow = PendingLedgerRecord & {
  agentName: string;
};

export type LocalReportTotals = {
  incomeClp: string;
  outflowClp: string;
  netClp: string;
  creditClp: string;
};

export type LocalPaymentBreakdown = {
  paymentMethod: (typeof paymentOrder)[number];
  acceptedEvents: string;
  incomeClp: string;
  outflowClp: string;
  netClp: string;
  creditClp: string;
};

export type LocalLedgerReport = {
  protocolVersion: typeof LOCAL_REPORT_VERSION;
  spaceId: string;
  synthetic: boolean;
  filters: LocalReportFilters;
  rows: LocalReportRow[];
  pendingRows: LocalPendingReportRow[];
  totals: LocalReportTotals;
  paymentBreakdown: LocalPaymentBreakdown[];
  eventRange: { firstSequence: string; lastSequence: string; acceptedEvents: string } | null;
  sourceLedgerDigest: string;
  logicalDigest: string;
};

export type BrowserReportSource = {
  accepted: AcceptedLedgerRecord[];
  pending: PendingLedgerRecord[];
};

export type LocalReportCsvManifest = {
  protocol_version: typeof LOCAL_REPORT_MANIFEST_VERSION;
  report_version: typeof LOCAL_REPORT_VERSION;
  synthetic_data: boolean;
  space_id: string;
  scope: {
    inclusive_local_date_start: string;
    inclusive_local_date_end: string;
    time_zone: string;
    event_type: ReportEventFilter;
    payment_method: ReportPaymentFilter;
    agent_assignment_id: string | null;
  };
  event_range: { first_sequence: string; last_sequence: string; accepted_events: string } | null;
  formulas: {
    income_clp: "sale + payment";
    outflow_clp: "expense";
    net_clp: "income_clp - outflow_clp";
    credit_clp: "credit (non-cash; excluded from net_clp)";
  };
  totals: LocalReportTotals;
  source_ledger_digest: string;
  report_logical_digest: string;
  csv: {
    filename: string;
    media_type: "text/csv;charset=utf-8";
    encoding: "UTF-8";
    line_endings: "CRLF";
    columns: readonly (typeof LOCAL_REPORT_CSV_COLUMNS)[number][];
    rows: string;
    formula_neutralization: "leading apostrophe before spreadsheet formula prefixes";
    sha256: string;
  };
  manifest_digest: string;
};

export type LocalReportCsvExport = {
  csvFilename: string;
  csvContents: string;
  manifestFilename: string;
  manifestContents: string;
  manifest: LocalReportCsvManifest;
};

export type LocalReportExecution = {
  /** Obsolete filter work can be stopped; accepted or pending source facts are never changed. */
  signal?: AbortSignal;
  /** Zero keeps the deterministic synchronous reference path used by domain tests. */
  yieldEvery?: number;
  yieldControl?: () => Promise<void>;
};

export type PreparedLocalLedger = {
  spaceId: string;
  synthetic: boolean;
  authorizedAgentNames: ReadonlyMap<string, string>;
  fullyLinked: readonly LocalReportRow[];
  pending: readonly PendingLedgerRecord[];
  sourceLedgerDigest: string;
};

function reportError(message: string): never {
  throw new Error(`El informe local no se puede verificar: ${message}`);
}

function canonicalUuid(value: string, label: string): string {
  if (!UUID.test(value)) reportError(`${label} no es un UUID canónico`);
  return value;
}

function positiveDecimal(value: string, label: string, maximum: bigint): bigint {
  if (!POSITIVE_DECIMAL.test(value)) reportError(`${label} no es un entero decimal canónico`);
  const parsed = BigInt(value);
  if (parsed > maximum) reportError(`${label} excede el límite canónico`);
  return parsed;
}

function canonicalTimestamp(value: string, label: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)
    || Number.isNaN(Date.parse(value)) || new Date(value).toISOString() !== value) {
    reportError(`${label} no es una fecha UTC canónica`);
  }
  return value;
}

function normalizedText(value: string, label: string, allowEmpty = false, maximum = 100_000): string {
  if (typeof value !== "string" || value.length > maximum || (!allowEmpty && value.length === 0)
    || value !== value.normalize("NFC") || [...value].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code < 32 && code !== 9 && code !== 10 && code !== 13;
    })) {
    reportError(`${label} no es texto NFC válido`);
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) reportError(`${label} contiene Unicode incompleto`);
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) reportError(`${label} contiene Unicode incompleto`);
  }
  return value;
}

function validKind(value: IntentKind): IntentKind {
  if (value !== "sale" && value !== "credit" && value !== "payment" && value !== "expense") {
    reportError("el evento tiene un tipo económico desconocido");
  }
  return value;
}

function validPayment(kind: IntentKind, value: PaymentMethod | null): PaymentMethod | null {
  const valid = kind === "credit"
    ? value === null
    : value === "efectivo" || value === "transferencia" || value === "otro";
  if (!valid) reportError("el medio de pago no coincide con el tipo aceptado");
  return value;
}

function validateDate(value: string, label: string): string {
  if (!DATE.test(value)) reportError(`${label} no usa AAAA-MM-DD`);
  const [year, month, day] = value.split("-").map(Number);
  const candidate = new Date(Date.UTC(year, month - 1, day));
  if (candidate.getUTCFullYear() !== year || candidate.getUTCMonth() !== month - 1 || candidate.getUTCDate() !== day) {
    reportError(`${label} no es una fecha del calendario`);
  }
  return value;
}

function validateTimeZone(value: string): string {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value }).format(0);
  } catch {
    reportError("la zona horaria no es reconocida por este dispositivo");
  }
  return value;
}

function localDateFormatter(timeZone: string): (timestamp: string) => string {
  validateTimeZone(timeZone);
  const formatter = new Intl.DateTimeFormat("en", {
    timeZone,
    calendar: "gregory",
    numberingSystem: "latn",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return (timestamp) => {
    const parts = formatter.formatToParts(new Date(timestamp));
    let year = "";
    let month = "";
    let day = "";
    for (const part of parts) {
      if (part.type === "year") year = part.value;
      else if (part.type === "month") month = part.value;
      else if (part.type === "day") day = part.value;
    }
    return `${year}-${month}-${day}`;
  };
}

/** Reuses one validated IANA formatter while callers scan a large ledger. */
export function createLocalDateProjector(timeZone: string): (timestamp: string) => string {
  const project = localDateFormatter(timeZone);
  return (timestamp) => project(canonicalTimestamp(timestamp, "occurrence_time"));
}

export function localDateForTimestamp(timestamp: string, timeZone: string): string {
  return createLocalDateProjector(timeZone)(timestamp);
}

function movementFor(kind: IntentKind): ReportMovement {
  if (kind === "sale" || kind === "payment") return "income";
  if (kind === "expense") return "outflow";
  return "non_cash";
}

function canonicalValue(value: unknown): unknown {
  if (typeof value === "string") return value.normalize("NFC");
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, canonicalValue(record[key])]));
  }
  return value;
}

export function canonicalReportStringify(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

async function sha256(value: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return `sha256:${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

async function sha256Canonical(value: unknown): Promise<string> {
  return sha256(canonicalReportStringify(value));
}

function validateAccepted(record: AcceptedLedgerRecord): AcceptedLedgerRecord {
  const kind = validKind(record.kind);
  const amount = positiveDecimal(record.amountClp, "amount_clp", MAX_SAFE_CLP).toString();
  const person = record.person === null ? null : normalizedText(record.person, "person");
  if ((kind === "credit" || kind === "payment") && person === null) reportError("fiados y abonos requieren la persona revisada");
  return {
    spaceId: canonicalUuid(record.spaceId, "space_id"),
    eventId: canonicalUuid(record.eventId, "event_id"),
    receiptId: canonicalUuid(record.receiptId, "receipt_id"),
    idempotencyKey: canonicalUuid(record.idempotencyKey, "idempotency_key"),
    localActivityId: canonicalUuid(record.localActivityId, "local_activity_id"),
    sequence: positiveDecimal(record.sequence, "sequence", MAX_U64).toString(),
    occurredAt: canonicalTimestamp(record.occurredAt, "occurred_at"),
    acceptedAt: record.acceptedAt === null ? null : canonicalTimestamp(record.acceptedAt, "accepted_at"),
    agentAssignmentId: canonicalUuid(record.agentAssignmentId, "agent_assignment_id"),
    confirmerId: record.confirmerId === null ? null : canonicalUuid(record.confirmerId, "confirmer_id"),
    kind,
    amountClp: amount,
    paymentMethod: validPayment(kind, record.paymentMethod),
    description: normalizedText(record.description, "description"),
    person,
    compensatesEventId: record.compensatesEventId === null ? null : canonicalUuid(record.compensatesEventId, "compensates_event_id"),
    synthetic: record.synthetic,
  };
}

function validatePending(record: PendingLedgerRecord): PendingLedgerRecord {
  const kind = validKind(record.kind);
  const person = record.person === null ? null : normalizedText(record.person, "pending.person");
  if ((kind === "credit" || kind === "payment") && person === null) reportError("un pendiente perdió la persona revisada");
  if (record.status !== "queued" && record.status !== "error") reportError("un pendiente tiene estado terminal o desconocido");
  if ((record.status === "queued" && record.error !== null) || (record.status === "error" && !record.error)) {
    reportError("un pendiente mezcla error y estado de forma contradictoria");
  }
  return {
    spaceId: canonicalUuid(record.spaceId, "pending.space_id"),
    idempotencyKey: canonicalUuid(record.idempotencyKey, "pending.idempotency_key"),
    localActivityId: canonicalUuid(record.localActivityId, "pending.local_activity_id"),
    enqueueOrdinal: positiveDecimal(record.enqueueOrdinal, "pending.enqueue_ordinal", MAX_U64).toString(),
    occurredAt: canonicalTimestamp(record.occurredAt, "pending.occurred_at"),
    agentAssignmentId: canonicalUuid(record.agentAssignmentId, "pending.agent_assignment_id"),
    kind,
    amountClp: positiveDecimal(record.amountClp, "pending.amount_clp", MAX_SAFE_CLP).toString(),
    paymentMethod: validPayment(kind, record.paymentMethod),
    description: normalizedText(record.description, "pending.description"),
    person,
    status: record.status,
    error: record.error === null ? null : normalizedText(record.error, "pending.error"),
    synthetic: record.synthetic,
  };
}

function canonicalFilters(filters: LocalReportFilters, authorizedAgents: ReadonlyMap<string, string>): LocalReportFilters {
  const dateStart = validateDate(filters.dateStart, "la fecha inicial");
  const dateEnd = validateDate(filters.dateEnd, "la fecha final");
  if (dateStart > dateEnd) reportError("la fecha inicial es posterior a la final");
  if (!["all", "efectivo", "transferencia", "otro", "sin_medio"].includes(filters.paymentMethod)) {
    reportError("el filtro de medio de pago no es conocido");
  }
  if (!["all", "sale", "credit", "payment", "expense"].includes(filters.eventType)) {
    reportError("el filtro de tipo no es conocido");
  }
  if (filters.agentAssignmentId !== null && !authorizedAgents.has(filters.agentAssignmentId)) {
    reportError("el filtro de agente está fuera del alcance autorizado");
  }
  return {
    dateStart,
    dateEnd,
    timeZone: validateTimeZone(filters.timeZone),
    paymentMethod: filters.paymentMethod,
    eventType: filters.eventType,
    agentAssignmentId: filters.agentAssignmentId,
  };
}

function matchesFilters(
  value: Pick<AcceptedLedgerRecord, "occurredAt" | "paymentMethod" | "kind" | "agentAssignmentId">,
  filters: LocalReportFilters,
  projectLocalDate: (timestamp: string) => string,
): boolean {
  const localDate = projectLocalDate(value.occurredAt);
  return localDate >= filters.dateStart && localDate <= filters.dateEnd
    && (filters.paymentMethod === "all" || (filters.paymentMethod === "sin_medio" ? value.paymentMethod === null : value.paymentMethod === filters.paymentMethod))
    && (filters.eventType === "all" || value.kind === filters.eventType)
    && (filters.agentAssignmentId === null || value.agentAssignmentId === filters.agentAssignmentId);
}

type MutableTotals = { income: bigint; outflow: bigint; credit: bigint; count: number };

function finalizedTotals(value: MutableTotals): LocalReportTotals {
  return {
    incomeClp: value.income.toString(),
    outflowClp: value.outflow.toString(),
    netClp: (value.income - value.outflow).toString(),
    creditClp: value.credit.toString(),
  };
}

function summariesFor(rows: readonly LocalReportRow[]): { totals: LocalReportTotals; paymentBreakdown: LocalPaymentBreakdown[] } {
  const empty = (): MutableTotals => ({ income: BigInt(0), outflow: BigInt(0), credit: BigInt(0), count: 0 });
  const all = empty();
  const payments = new Map<(typeof paymentOrder)[number], MutableTotals>(paymentOrder.map((method) => [method, empty()]));
  for (const row of rows) {
    const amount = BigInt(row.amountClp);
    const method = row.paymentMethod ?? "sin_medio";
    const matching = payments.get(method)!;
    all.count += 1;
    matching.count += 1;
    if (row.movement === "income") {
      all.income += amount;
      matching.income += amount;
    } else if (row.movement === "outflow") {
      all.outflow += amount;
      matching.outflow += amount;
    } else {
      all.credit += amount;
      matching.credit += amount;
    }
  }
  return {
    totals: finalizedTotals(all),
    paymentBreakdown: paymentOrder.flatMap((paymentMethod) => {
      const matching = payments.get(paymentMethod)!;
      return matching.count === 0 ? [] : [{
        paymentMethod,
        acceptedEvents: String(matching.count),
        ...finalizedTotals(matching),
      }];
    }),
  };
}

function decimalOrder(left: string, right: string): number {
  return left.length - right.length || left.localeCompare(right);
}

function defaultYieldControl(): Promise<void> {
  const candidate = (globalThis as typeof globalThis & { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (candidate?.yield) return candidate.yield();
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function reportCheckpoint(processed: number, execution: LocalReportExecution): Promise<void> {
  if (execution.signal?.aborted) throw new DOMException("Derivación de informe cancelada", "AbortError");
  const yieldEvery = execution.yieldEvery ?? (typeof document === "undefined" ? 0 : LOCAL_REPORT_BROWSER_BATCH_SIZE);
  if (yieldEvery <= 0 || processed === 0 || processed % yieldEvery !== 0) return;
  await (execution.yieldControl ?? defaultYieldControl)();
  if (execution.signal?.aborted) throw new DOMException("Derivación de informe cancelada", "AbortError");
}

type AuthorizedLedgerInput = {
  spaceId: string;
  synthetic: boolean;
  authorizedAgents: readonly AuthorizedReportAgent[];
  accepted: readonly AcceptedLedgerRecord[];
  pending?: readonly PendingLedgerRecord[];
  execution?: LocalReportExecution;
};

function authorizedAgentMap(input: Pick<AuthorizedLedgerInput, "spaceId" | "authorizedAgents">): Map<string, string> {
  canonicalUuid(input.spaceId, "space_id");
  const authorizedAgents = new Map<string, string>();
  for (const agent of input.authorizedAgents) {
    canonicalUuid(agent.id, "authorized agent id");
    normalizedText(agent.name, "authorized agent name");
    if (authorizedAgents.has(agent.id)) reportError("el alcance contiene una asignación duplicada");
    authorizedAgents.set(agent.id, agent.name);
  }
  return authorizedAgents;
}

function sourceDigestRecords(rows: readonly LocalReportRow[]) {
  return rows.map((record) => ({
    spaceId: record.spaceId,
    eventId: record.eventId,
    receiptId: record.receiptId,
    idempotencyKey: record.idempotencyKey,
    localActivityId: record.localActivityId,
    sequence: record.sequence,
    occurredAt: record.occurredAt,
    acceptedAt: record.acceptedAt,
    agentAssignmentId: record.agentAssignmentId,
    confirmerId: record.confirmerId,
    kind: record.kind,
    amountClp: record.amountClp,
    paymentMethod: record.paymentMethod,
    description: record.description,
    person: record.person,
    compensatesEventId: record.compensatesEventId,
    synthetic: record.synthetic,
  }));
}

/**
 * Validates and links the authorized ledger once. Filter changes reuse this
 * preparation so they do not repeat ACK/canonical work or source hashing.
 */
export async function prepareAuthorizedLedger(input: AuthorizedLedgerInput): Promise<PreparedLocalLedger> {
  const execution = input.execution ?? {};
  const authorizedAgents = authorizedAgentMap(input);
  await reportCheckpoint(1, execution);

  const accepted: AcceptedLedgerRecord[] = [];
  for (const candidate of input.accepted) {
    if (candidate.spaceId !== input.spaceId || !authorizedAgents.has(candidate.agentAssignmentId)) continue;
    const record = validateAccepted(candidate);
    if (record.synthetic !== input.synthetic) reportError("el ledger mezcla la clasificación de demostración y registros reales");
    accepted.push(record);
    await reportCheckpoint(accepted.length, execution);
  }
  accepted.sort((left, right) => decimalOrder(left.sequence, right.sequence) || left.eventId.localeCompare(right.eventId));

  const eventIds = new Set<string>();
  const receiptIds = new Set<string>();
  const keys = new Set<string>();
  const localIds = new Set<string>();
  const sequences = new Set<string>();
  const byEvent = new Map<string, AcceptedLedgerRecord>();
  for (const record of accepted) {
    if (eventIds.has(record.eventId) || receiptIds.has(record.receiptId) || keys.has(record.idempotencyKey)
      || localIds.has(record.localActivityId) || sequences.has(record.sequence)) {
      reportError("el ledger visible contiene IDs o secuencias duplicadas");
    }
    eventIds.add(record.eventId);
    receiptIds.add(record.receiptId);
    keys.add(record.idempotencyKey);
    localIds.add(record.localActivityId);
    sequences.add(record.sequence);
    byEvent.set(record.eventId, record);
  }

  const fullyLinked: LocalReportRow[] = [];
  for (const record of accepted) {
    // A compensation target outside this exact authorized scope is omitted;
    // neither its ID nor its existence may leak through this report.
    const target = record.compensatesEventId ? byEvent.get(record.compensatesEventId) : undefined;
    if (target && decimalOrder(target.sequence, record.sequence) >= 0) {
      reportError("una compensación no apunta a un evento anterior");
    }
    fullyLinked.push({
      ...record,
      compensatesEventId: target?.eventId ?? null,
      agentName: authorizedAgents.get(record.agentAssignmentId)!,
      movement: movementFor(record.kind),
      correctionTargetSequence: target?.sequence ?? null,
      correctionTargetLocalActivityId: target?.localActivityId ?? null,
    });
    await reportCheckpoint(fullyLinked.length, execution);
  }

  const pending: PendingLedgerRecord[] = [];
  for (const candidate of input.pending ?? []) {
    if (candidate.spaceId !== input.spaceId || !authorizedAgents.has(candidate.agentAssignmentId)) continue;
    const record = validatePending(candidate);
    if (record.synthetic !== input.synthetic) reportError("los pendientes mezclan demostración y registros reales");
    pending.push(record);
    await reportCheckpoint(pending.length, execution);
  }
  pending.sort((left, right) => decimalOrder(left.enqueueOrdinal, right.enqueueOrdinal) || left.idempotencyKey.localeCompare(right.idempotencyKey));
  const pendingKeys = new Set<string>();
  const pendingOrdinals = new Set<string>();
  for (const record of pending) {
    if (pendingKeys.has(record.idempotencyKey) || pendingOrdinals.has(record.enqueueOrdinal) || keys.has(record.idempotencyKey)) {
      reportError("los pendientes visibles duplican idempotencia u orden FIFO");
    }
    pendingKeys.add(record.idempotencyKey);
    pendingOrdinals.add(record.enqueueOrdinal);
  }

  const sourceLedgerDigest = await sha256Canonical({
    protocol_version: LOCAL_REPORT_VERSION,
    source: "accepted_append_only_economic_ledger",
    space_id: input.spaceId,
    synthetic_data: input.synthetic,
    records: sourceDigestRecords(fullyLinked),
  });
  return {
    spaceId: input.spaceId,
    synthetic: input.synthetic,
    authorizedAgentNames: authorizedAgents,
    fullyLinked,
    pending,
    sourceLedgerDigest,
  };
}

/** Applies inclusive filters and formulas to an already validated ledger. */
export async function projectPreparedLedger(
  prepared: PreparedLocalLedger,
  rawFilters: LocalReportFilters,
  execution: LocalReportExecution = {},
): Promise<LocalLedgerReport> {
  const filters = canonicalFilters(rawFilters, prepared.authorizedAgentNames);
  const projectLocalDate = localDateFormatter(filters.timeZone);
  const rows: LocalReportRow[] = [];
  let filteredAccepted = 0;
  for (const record of prepared.fullyLinked) {
    if (matchesFilters(record, filters, projectLocalDate)) rows.push(record);
    filteredAccepted += 1;
    await reportCheckpoint(filteredAccepted, execution);
  }
  const pendingRows: LocalPendingReportRow[] = [];
  let filteredPending = 0;
  for (const record of prepared.pending) {
    if (matchesFilters(record, filters, projectLocalDate)) pendingRows.push({
      ...record,
      agentName: prepared.authorizedAgentNames.get(record.agentAssignmentId)!,
    });
    filteredPending += 1;
    await reportCheckpoint(filteredPending, execution);
  }
  const { totals, paymentBreakdown } = summariesFor(rows);
  const eventRange = rows.length === 0 ? null : {
    firstSequence: rows[0].sequence,
    lastSequence: rows[rows.length - 1].sequence,
    acceptedEvents: String(rows.length),
  };
  const logicalDigest = await sha256Canonical({
    protocol_version: LOCAL_REPORT_VERSION,
    source_ledger_digest: prepared.sourceLedgerDigest,
    space_id: prepared.spaceId,
    synthetic_data: prepared.synthetic,
    filters,
    rows,
    totals,
    payment_breakdown: paymentBreakdown,
    event_range: eventRange,
  });
  return {
    protocolVersion: LOCAL_REPORT_VERSION,
    spaceId: prepared.spaceId,
    synthetic: prepared.synthetic,
    filters,
    rows,
    pendingRows,
    totals,
    paymentBreakdown,
    eventRange,
    sourceLedgerDigest: prepared.sourceLedgerDigest,
    logicalDigest,
  };
}

/**
 * Derives one authorized report. Scope filtering happens before validation so
 * malformed or numerous records outside the grant cannot affect errors,
 * options, counts, digests, or timing-sensitive report work.
 */
export async function deriveLocalLedgerReport(input: {
  spaceId: string;
  synthetic: boolean;
  authorizedAgents: readonly AuthorizedReportAgent[];
  accepted: readonly AcceptedLedgerRecord[];
  pending?: readonly PendingLedgerRecord[];
  filters: LocalReportFilters;
  execution?: LocalReportExecution;
}): Promise<LocalLedgerReport> {
  const prepared = await prepareAuthorizedLedger(input);
  return projectPreparedLedger(prepared, input.filters, input.execution);
}

function activityCommand(activity: BrowserActivity, profileId: string): FinancialOutboxItem {
  return {
    kind: "financial",
    id: activity.receipt,
    spaceId: activity.spaceId,
    assignmentId: activity.agentAssignmentId,
    queuedAt: activity.createdAt,
    command: {
      idempotency_key: activity.receipt,
      confirmed_by: profileId,
      proposal: {
        id: activity.id,
        space_id: activity.spaceId,
        agent_assignment_id: activity.agentAssignmentId,
        kind: activity.kind,
        description: activity.description,
        amount: activity.amountClp,
        person: activity.person || null,
        payment_method: activity.paymentMethod,
        risk: "amber",
      },
    },
  };
}

/**
 * Projects the current browser v1 state without inventing v2 fields. Only a
 * complete, materially bound ACK becomes an accepted event. Queued/error
 * commands remain a separate FIFO list and never enter totals or CSV.
 */
export function reportSourceFromBrowserState(input: {
  state: Pick<BrowserPersistedState, "activities">;
  outbox: readonly OutboxItem[];
  spaceId: string;
  profileId: string;
  authorizedAgents: readonly Pick<BrowserAgent, "id" | "name">[];
  synthetic: boolean;
}): BrowserReportSource {
  canonicalUuid(input.spaceId, "space_id");
  canonicalUuid(input.profileId, "profile_id");
  const authorized = new Set(input.authorizedAgents.map((agent) => agent.id));
  const visibleActivities = input.state.activities.filter((activity) => activity.spaceId === input.spaceId && authorized.has(activity.agentAssignmentId));
  const visibleOutboxItems = input.outbox
    .filter((item) => item.spaceId === input.spaceId && item.kind !== "agent_control"
      && authorized.has(item.command.proposal.agent_assignment_id));
  const visibleOutbox = new Map(visibleOutboxItems.map((item) => [item.id, item]));
  if (visibleOutbox.size !== visibleOutboxItems.length) reportError("la outbox visible duplica una clave económica");

  const accepted: AcceptedLedgerRecord[] = [];
  const pending: PendingLedgerRecord[] = [];
  const consumedOutbox = new Set<string>();
  for (const activity of visibleActivities) {
    if (activity.syncStatus === "confirmed") {
      if (visibleOutbox.has(activity.receipt)) reportError("un evento aceptado todavía aparece en la outbox");
      if (!activity.remoteEvent || !activity.remoteReceipt || !activity.remoteEventId || !activity.remoteReceiptId || !activity.remoteSequence) {
        reportError("un registro confirmado no conserva su evento y recibo completos");
      }
      if (activity.amount !== String(activity.amountClp)) reportError("un registro confirmado cambió su CLP canónico revisado");
      const ack = validateAck(activityCommand(activity, input.profileId), {
        protocol_version: "rutbusiness.sync.ack.v1",
        space_id: activity.spaceId,
        idempotency_key: activity.receipt,
        accepted_event: activity.remoteEvent,
        receipt: activity.remoteReceipt,
      });
      if (activity.remoteEventId !== ack.accepted_event.id || activity.remoteReceiptId !== ack.receipt.id
        || activity.remoteSequence !== ack.accepted_event.sequence) {
        reportError("los punteros locales no coinciden con el ACK aceptado");
      }
      accepted.push({
        spaceId: activity.spaceId,
        eventId: ack.accepted_event.id,
        receiptId: ack.receipt.id,
        idempotencyKey: activity.receipt,
        localActivityId: activity.id,
        sequence: String(ack.accepted_event.sequence),
        occurredAt: activity.createdAt,
        // v1 has no accepted/recorded timestamp and no correction relation.
        acceptedAt: null,
        agentAssignmentId: ack.accepted_event.agent_assignment_id,
        confirmerId: null,
        kind: ack.accepted_event.kind,
        amountClp: String(ack.accepted_event.amount),
        paymentMethod: ack.accepted_event.payment_method,
        description: ack.accepted_event.description,
        person: ack.accepted_event.person,
        compensatesEventId: null,
        synthetic: input.synthetic,
      });
      continue;
    }
    if (activity.syncStatus !== "queued" && activity.syncStatus !== "error") continue;
    const item = visibleOutbox.get(activity.receipt);
    if (!item || item.kind === "agent_control") reportError("un pendiente perdió su comando FIFO revisado");
    consumedOutbox.add(item.id);
    const proposal = item.command.proposal;
    if (item.assignmentId !== activity.agentAssignmentId || item.queuedAt !== activity.createdAt
      || proposal.id !== activity.id || proposal.space_id !== activity.spaceId || proposal.agent_assignment_id !== activity.agentAssignmentId
      || proposal.kind !== activity.kind || proposal.description !== activity.description || proposal.amount !== activity.amountClp
      || proposal.person !== (activity.person || null) || proposal.payment_method !== activity.paymentMethod
      || item.command.confirmed_by !== input.profileId || !Number.isSafeInteger(item.enqueueOrdinal) || Number(item.enqueueOrdinal) <= 0) {
      reportError("un pendiente cambió su tipo, pago, monto, alcance u orden revisado");
    }
    if (activity.syncStatus === "error" && !activity.syncError) reportError("un pendiente con error no conserva su detalle local");
    pending.push({
      spaceId: activity.spaceId,
      idempotencyKey: activity.receipt,
      localActivityId: activity.id,
      enqueueOrdinal: String(item.enqueueOrdinal),
      occurredAt: activity.createdAt,
      agentAssignmentId: activity.agentAssignmentId,
      kind: proposal.kind,
      amountClp: String(proposal.amount),
      paymentMethod: proposal.payment_method,
      description: proposal.description,
      person: proposal.person,
      status: activity.syncStatus,
      error: activity.syncStatus === "error" ? activity.syncError! : null,
      synthetic: input.synthetic,
    });
  }
  if (visibleOutboxItems.some((item) => !consumedOutbox.has(item.id))) {
    reportError("la outbox visible contiene un comando económico sin ficha local pendiente");
  }
  return { accepted, pending };
}

function neutralizeFormula(value: string): string {
  // Keep the original value visible while preventing spreadsheet programs from
  // interpreting user-entered text as a formula after CSV import.
  return /^(?:[\t\r\n]|[ \t\r\n\u00a0]*[=+\-@])/u.test(value) ? `'${value}` : value;
}

export function escapeReportCsvField(value: string): string {
  const safe = neutralizeFormula(value.normalize("NFC"));
  return /[",\r\n]/u.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export async function createLocalReportCsvExport(
  report: LocalLedgerReport,
  options: { includeAssignmentFields: boolean; includeConfirmerFields: boolean },
  execution: LocalReportExecution = {},
): Promise<LocalReportCsvExport> {
  // Join line strings once. Do not keep a second object-shaped copy of the
  // ledger, and do not concatenate a growing CSV in the hot loop.
  const lines = [LOCAL_REPORT_CSV_COLUMNS.join(",")];
  let processed = 0;
  for (const row of report.rows) {
    const values: Record<(typeof LOCAL_REPORT_CSV_COLUMNS)[number], string> = {
      report_version: LOCAL_REPORT_VERSION,
      synthetic_data: String(report.synthetic),
      space_id: report.spaceId,
      sequence: row.sequence,
      event_id: row.eventId,
      receipt_id: row.receiptId,
      idempotency_key: row.idempotencyKey,
      local_activity_id: row.localActivityId,
      event_type: row.kind,
      movement: row.movement,
      amount_clp: row.amountClp,
      payment_method: row.paymentMethod ?? "",
      occurred_at: row.occurredAt,
      accepted_at: row.acceptedAt ?? "",
      agent_assignment_id: options.includeAssignmentFields ? row.agentAssignmentId : "",
      agent_name: options.includeAssignmentFields ? row.agentName : "",
      confirmer_id: options.includeConfirmerFields ? row.confirmerId ?? "" : "",
      description: row.description,
      person: row.person ?? "",
      compensates_event_id: row.compensatesEventId ?? "",
    };
    lines.push(LOCAL_REPORT_CSV_COLUMNS.map((column) => escapeReportCsvField(values[column])).join(","));
    processed += 1;
    await reportCheckpoint(processed, execution);
  }
  const csvContents = `${lines.join("\r\n")}\r\n`;
  const scopeSlug = report.spaceId.slice(0, 8);
  const classification = report.synthetic ? "datos-ficticios-demostracion" : "datos-locales";
  const base = `rutbusiness-informe-local-${classification}-${scopeSlug}-${report.filters.dateStart}-${report.filters.dateEnd}`;
  const csvFilename = `${base}.csv`;
  const manifestFilename = `${base}.manifest.json`;
  const csvDigest = await sha256(csvContents);
  const unsigned = {
    protocol_version: LOCAL_REPORT_MANIFEST_VERSION,
    report_version: LOCAL_REPORT_VERSION,
    synthetic_data: report.synthetic,
    space_id: report.spaceId,
    scope: {
      inclusive_local_date_start: report.filters.dateStart,
      inclusive_local_date_end: report.filters.dateEnd,
      time_zone: report.filters.timeZone,
      event_type: report.filters.eventType,
      payment_method: report.filters.paymentMethod,
      agent_assignment_id: report.filters.agentAssignmentId,
    },
    event_range: report.eventRange === null ? null : {
      first_sequence: report.eventRange.firstSequence,
      last_sequence: report.eventRange.lastSequence,
      accepted_events: report.eventRange.acceptedEvents,
    },
    formulas: {
      income_clp: "sale + payment" as const,
      outflow_clp: "expense" as const,
      net_clp: "income_clp - outflow_clp" as const,
      credit_clp: "credit (non-cash; excluded from net_clp)" as const,
    },
    totals: report.totals,
    source_ledger_digest: report.sourceLedgerDigest,
    report_logical_digest: report.logicalDigest,
    csv: {
      filename: csvFilename,
      media_type: "text/csv;charset=utf-8" as const,
      encoding: "UTF-8" as const,
      line_endings: "CRLF" as const,
      columns: LOCAL_REPORT_CSV_COLUMNS,
      rows: String(report.rows.length),
      formula_neutralization: "leading apostrophe before spreadsheet formula prefixes" as const,
      sha256: csvDigest,
    },
  } as const;
  const manifest: LocalReportCsvManifest = {
    ...unsigned,
    manifest_digest: await sha256Canonical(unsigned),
  };
  return {
    csvFilename,
    csvContents,
    manifestFilename,
    manifestContents: `${canonicalReportStringify(manifest)}\n`,
    manifest,
  };
}
