import assert from "node:assert/strict";
import test from "node:test";
import {
  createLocalReportCsvExport,
  deriveLocalLedgerReport,
  LOCAL_REPORT_CSV_COLUMNS,
  LOCAL_REPORT_VERSION,
  localDateForTimestamp,
  reportSourceFromBrowserState,
} from "../app/local-report.ts";
import type {
  AcceptedLedgerRecord,
  AuthorizedReportAgent,
  LocalReportFilters,
  PendingLedgerRecord,
} from "../app/local-report.ts";
import type { BrowserActivity, BrowserPersistedState } from "../app/local-backup.ts";
import type { IntentKind, OutboxItem, PaymentMethod, SyncAck } from "../app/sync-contract.ts";

const SPACE = "0195f000-0000-7000-8000-000000000001";
const OTHER_SPACE = "0195f000-0000-7000-8000-000000000002";
const PROFILE = "0195f000-0000-7000-8000-000000000201";
const AGENT = "0195f000-0000-7000-8000-000000000101";
const OTHER_AGENT = "0195f000-0000-7000-8000-000000000102";
const HIDDEN_AGENT = "0195f000-0000-7000-8000-000000000199";
const agents: AuthorizedReportAgent[] = [
  { id: AGENT, name: "Caja Ñandú" },
  { id: OTHER_AGENT, name: "Cobranzas" },
];

function uuid(number: number): string {
  return `0195f000-0000-7000-8000-${String(number).padStart(12, "0")}`;
}

function accepted(sequence: number, patch: Partial<AcceptedLedgerRecord> = {}): AcceptedLedgerRecord {
  const kind = patch.kind ?? "sale";
  return {
    spaceId: SPACE,
    eventId: uuid(1_000 + sequence),
    receiptId: uuid(2_000 + sequence),
    idempotencyKey: uuid(3_000 + sequence),
    localActivityId: uuid(4_000 + sequence),
    sequence: String(sequence),
    occurredAt: `2026-01-${String(sequence).padStart(2, "0")}T12:00:00.000Z`,
    acceptedAt: `2026-01-${String(sequence).padStart(2, "0")}T12:00:01.000Z`,
    agentAssignmentId: AGENT,
    confirmerId: PROFILE,
    kind,
    amountClp: "1000",
    paymentMethod: kind === "credit" ? null : "efectivo",
    description: `Evento ${sequence}`,
    person: kind === "credit" || kind === "payment" ? "Ana" : null,
    compensatesEventId: null,
    synthetic: false,
    ...patch,
  };
}

function filters(patch: Partial<LocalReportFilters> = {}): LocalReportFilters {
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

async function report(records: AcceptedLedgerRecord[], patch: Partial<LocalReportFilters> = {}, pending: PendingLedgerRecord[] = []) {
  return deriveLocalLedgerReport({
    spaceId: SPACE,
    synthetic: false,
    authorizedAgents: agents,
    accepted: records,
    pending,
    filters: filters(patch),
  });
}

function parseCsv(contents: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < contents.length; index += 1) {
    const character = contents[index];
    if (quoted) {
      if (character === '"' && contents[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') quoted = false;
      else field += character;
      continue;
    }
    if (character === '"') quoted = true;
    else if (character === ",") { row.push(field); field = ""; }
    else if (character === "\r" && contents[index + 1] === "\n") {
      row.push(field); rows.push(row); row = []; field = ""; index += 1;
    } else field += character;
  }
  assert.equal(quoted, false);
  assert.deepEqual(row, []);
  assert.equal(field, "");
  return rows;
}

test("golden totals use canonical integer CLP, explicit movement formulas, payment breakdown, and correction traces", async () => {
  const maximum = "9007199254740991";
  const first = accepted(1, { kind: "sale", amountClp: maximum, paymentMethod: "transferencia" });
  const records = [
    first,
    accepted(2, { kind: "payment", amountClp: maximum, paymentMethod: "efectivo", agentAssignmentId: OTHER_AGENT }),
    accepted(3, { kind: "credit", amountClp: maximum, paymentMethod: null, person: "Zoë" }),
    accepted(4, { kind: "expense", amountClp: maximum, paymentMethod: "otro", compensatesEventId: first.eventId }),
  ];
  const result = await report(records);

  assert.deepEqual(result.totals, {
    incomeClp: "18014398509481982",
    outflowClp: maximum,
    netClp: maximum,
    creditClp: maximum,
  });
  assert.deepEqual(result.eventRange, { firstSequence: "1", lastSequence: "4", acceptedEvents: "4" });
  assert.deepEqual(result.paymentBreakdown.map((entry) => entry.paymentMethod), ["efectivo", "transferencia", "otro", "sin_medio"]);
  assert.deepEqual(result.paymentBreakdown[3], {
    paymentMethod: "sin_medio", acceptedEvents: "1", incomeClp: "0", outflowClp: "0", netClp: "0", creditClp: maximum,
  });
  assert.equal(result.rows[3].correctionTargetSequence, "1");
  assert.equal(result.rows[3].correctionTargetLocalActivityId, first.localActivityId);
  assert.match(result.sourceLedgerDigest, /^sha256:[0-9a-f]{64}$/u);
  assert.match(result.logicalDigest, /^sha256:[0-9a-f]{64}$/u);

  const changedHistory = records.map((entry) => ({ ...entry }));
  changedHistory[0].amountClp = "9007199254740990";
  assert.notEqual((await report(changedHistory)).sourceLedgerDigest, result.sourceLedgerDigest);
});

test("sequence, never timestamps or UUIDs, fixes chronological FIFO detail and compensation must point backward", async () => {
  const timestamp = "2026-03-01T01:02:03.000Z";
  const records = [
    accepted(3, { occurredAt: timestamp, eventId: uuid(8_001) }),
    accepted(1, { occurredAt: timestamp, eventId: uuid(8_999) }),
    accepted(2, { occurredAt: timestamp, eventId: uuid(8_500) }),
  ];
  const result = await report(records);
  assert.deepEqual(result.rows.map((row) => row.sequence), ["1", "2", "3"]);

  const forward = [accepted(1), accepted(2)];
  forward[0].compensatesEventId = forward[1].eventId;
  await assert.rejects(report(forward), /compensación.*evento anterior/u);
});

test("payment, type, and authorized-agent filters are explicit and deterministic", async () => {
  const records = [
    accepted(1, { kind: "sale", paymentMethod: "efectivo", agentAssignmentId: AGENT }),
    accepted(2, { kind: "sale", paymentMethod: "transferencia", agentAssignmentId: OTHER_AGENT }),
    accepted(3, { kind: "expense", paymentMethod: "transferencia", agentAssignmentId: OTHER_AGENT }),
    accepted(4, { kind: "credit", paymentMethod: null, person: "Iris", agentAssignmentId: OTHER_AGENT }),
  ];
  const selected = await report(records, {
    paymentMethod: "transferencia", eventType: "sale", agentAssignmentId: OTHER_AGENT,
  });
  assert.deepEqual(selected.rows.map((row) => row.sequence), ["2"]);
  assert.deepEqual(selected.totals, { incomeClp: "1000", outflowClp: "0", netClp: "1000", creditClp: "0" });
  const same = await report(records.slice().reverse(), {
    paymentMethod: "transferencia", eventType: "sale", agentAssignmentId: OTHER_AGENT,
  });
  assert.equal(same.logicalDigest, selected.logicalDigest);
  assert.deepEqual((await report(records, { paymentMethod: "sin_medio" })).rows.map((row) => row.sequence), ["4"]);
});

test("inclusive local-date filters use the shown IANA timezone at midnight edges", async () => {
  const edge = accepted(1, { occurredAt: "2026-01-01T02:30:00.000Z" });
  assert.equal(localDateForTimestamp(edge.occurredAt, "America/Santiago"), "2025-12-31");
  const local = await report([edge], {
    dateStart: "2025-12-31", dateEnd: "2025-12-31", timeZone: "America/Santiago",
  });
  const utc = await report([edge], {
    dateStart: "2025-12-31", dateEnd: "2025-12-31", timeZone: "UTC",
  });
  assert.equal(local.rows.length, 1);
  assert.equal(utc.rows.length, 0);
  assert.equal(utc.eventRange, null);
  assert.notEqual(local.logicalDigest, utc.logicalDigest);
});

test("unauthorized spaces and agents cannot affect errors, counts, digests, filters, links, or export rows", async () => {
  const visible = accepted(1);
  const hidden = accepted(2, {
    agentAssignmentId: HIDDEN_AGENT,
    amountClp: "not-money",
    description: "PRIVATE AGENT MEMORY",
  });
  const hiddenSpace = accepted(3, { spaceId: OTHER_SPACE, amountClp: "also-invalid" });
  const baseline = await report([visible]);
  const scoped = await report([hidden, hiddenSpace, visible]);
  assert.equal(scoped.sourceLedgerDigest, baseline.sourceLedgerDigest);
  assert.equal(scoped.logicalDigest, baseline.logicalDigest);
  assert.deepEqual(scoped.rows.map((row) => row.agentAssignmentId), [AGENT]);
  assert.equal(canonicalText(scoped).includes(HIDDEN_AGENT), false);
  assert.equal(canonicalText(scoped).includes("PRIVATE AGENT MEMORY"), false);
  await assert.rejects(report([visible], { agentAssignmentId: HIDDEN_AGENT }), /fuera del alcance autorizado/u);

  const exported = await createLocalReportCsvExport(scoped, { includeAssignmentFields: true, includeConfirmerFields: false });
  assert.equal(exported.csvContents.includes(HIDDEN_AGENT), false);
  assert.equal(exported.manifestContents.includes(HIDDEN_AGENT), false);
});

function canonicalText(value: unknown): string {
  return JSON.stringify(value);
}

test("browser projection trusts only complete ACK-bound accepted economics and keeps FIFO pending rows outside totals", async () => {
  const ack: SyncAck = {
    protocol_version: "rutbusiness.sync.ack.v1",
    space_id: SPACE,
    idempotency_key: uuid(30_001),
    accepted_event: {
      id: uuid(10_001), sequence: 7, space_id: SPACE, agent_assignment_id: AGENT,
      kind: "sale", amount: 4_500, description: "Tomates", person: null,
      payment_method: "efectivo", command_key: uuid(30_001),
    },
    receipt: {
      id: uuid(20_001), command_key: uuid(30_001), space_id: SPACE, agent_assignment_id: AGENT,
      ledger_event_id: uuid(10_001), kind: "sale", amount: 4_500, payment_method: "efectivo",
    },
  };
  const confirmed: BrowserActivity = {
    id: uuid(40_001), spaceId: SPACE, agentAssignmentId: AGENT, kind: "sale", description: "Tomates",
    amount: "4500", amountClp: 4_500, person: "", paymentMethod: "efectivo",
    createdAt: "2026-04-01T10:00:00.000Z", receipt: uuid(30_001), syncStatus: "confirmed",
    remoteEventId: ack.accepted_event.id, remoteReceiptId: ack.receipt.id, remoteSequence: 7,
    remoteEvent: ack.accepted_event, remoteReceipt: ack.receipt,
  };
  const pendingActivity: BrowserActivity = {
    id: uuid(40_002), spaceId: SPACE, agentAssignmentId: AGENT, kind: "expense", description: "Caja, cinta",
    amount: "800", amountClp: 800, person: "", paymentMethod: "transferencia",
    createdAt: "2026-04-01T11:00:00.000Z", receipt: uuid(30_002), syncStatus: "queued",
  };
  const outbox: OutboxItem = {
    kind: "financial", id: pendingActivity.receipt, spaceId: SPACE, assignmentId: AGENT,
    queuedAt: pendingActivity.createdAt, enqueueOrdinal: 19,
    command: {
      idempotency_key: pendingActivity.receipt, confirmed_by: PROFILE,
      proposal: {
        id: pendingActivity.id, space_id: SPACE, agent_assignment_id: AGENT, kind: "expense",
        description: pendingActivity.description, amount: 800, person: null,
        payment_method: "transferencia", risk: "amber",
      },
    },
  };
  const state: Pick<BrowserPersistedState, "activities"> = { activities: [pendingActivity, confirmed] };
  const source = reportSourceFromBrowserState({
    state, outbox: [outbox], spaceId: SPACE, profileId: PROFILE, authorizedAgents: agents, synthetic: false,
  });
  const result = await deriveLocalLedgerReport({
    spaceId: SPACE, synthetic: false, authorizedAgents: agents, ...source, filters: filters({ dateStart: "2026-04-01", dateEnd: "2026-04-01" }),
  });
  assert.equal(result.rows.length, 1);
  assert.equal(result.pendingRows.length, 1);
  assert.deepEqual(result.totals, { incomeClp: "4500", outflowClp: "0", netClp: "4500", creditClp: "0" });
  assert.equal(result.pendingRows[0].enqueueOrdinal, "19");
  assert.equal(result.pendingRows[0].amountClp, "800");

  for (const patch of [
    { paymentMethod: "transferencia" as PaymentMethod },
    { kind: "expense" as IntentKind },
    { amountClp: 4_501, amount: "4501" },
  ]) {
    const tampered = { ...confirmed, ...patch };
    assert.throws(() => reportSourceFromBrowserState({
      state: { activities: [tampered] }, outbox: [], spaceId: SPACE, profileId: PROFILE, authorizedAgents: agents, synthetic: false,
    }), /no coincide|cambió/u);
  }

  const hiddenTamper = { ...confirmed, agentAssignmentId: HIDDEN_AGENT, amountClp: Number.NaN, amount: "tampered" };
  assert.deepEqual(reportSourceFromBrowserState({
    state: { activities: [hiddenTamper, confirmed] }, outbox: [], spaceId: SPACE, profileId: PROFILE, authorizedAgents: agents, synthetic: false,
  }).accepted.length, 1);

  const staleAcceptedOutbox: OutboxItem = {
    ...outbox,
    id: confirmed.receipt,
    queuedAt: confirmed.createdAt,
    command: {
      ...outbox.command,
      idempotency_key: confirmed.receipt,
      proposal: {
        ...outbox.command.proposal,
        id: confirmed.id,
        kind: confirmed.kind,
        description: confirmed.description,
        amount: confirmed.amountClp,
        payment_method: confirmed.paymentMethod,
      },
    },
  };
  assert.throws(() => reportSourceFromBrowserState({
    state: { activities: [confirmed] }, outbox: [staleAcceptedOutbox], spaceId: SPACE, profileId: PROFILE, authorizedAgents: agents, synthetic: false,
  }), /evento aceptado.*outbox/u);
  assert.throws(() => reportSourceFromBrowserState({
    state: { activities: [confirmed] }, outbox: [{ ...outbox, id: uuid(30_099), command: { ...outbox.command, idempotency_key: uuid(30_099) } }],
    spaceId: SPACE, profileId: PROFILE, authorizedAgents: agents, synthetic: false,
  }), /comando económico sin ficha local pendiente/u);
});

test("CSV is deterministic UTF-8/RFC 4180, neutralizes formulas, fixes columns, and marks synthetic data in its manifest", async () => {
  const descriptions = [
    "coma, aquí",
    "dice \"hola\"",
    "línea uno\nlínea dos",
    "Unicode: Ñandú, café, 東京",
    "=SUM(1,2)",
    "+cmd",
    "-2+3",
    "@lookup",
    "\tformula",
    "\rformula",
    "\n=hidden",
  ];
  const records = descriptions.map((description, index) => accepted(index + 1, {
    description,
    occurredAt: `2026-05-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
  }));
  const result = await deriveLocalLedgerReport({
    spaceId: SPACE,
    synthetic: true,
    authorizedAgents: agents,
    accepted: records.map((record) => ({ ...record, synthetic: true })),
    filters: filters({ dateStart: "2026-05-01", dateEnd: "2026-05-31" }),
  });
  const first = await createLocalReportCsvExport(result, { includeAssignmentFields: true, includeConfirmerFields: true });
  const second = await createLocalReportCsvExport(result, { includeAssignmentFields: true, includeConfirmerFields: true });
  assert.deepEqual(second, first);
  assert.equal(new TextDecoder("utf-8", { fatal: true }).decode(new TextEncoder().encode(first.csvContents)), first.csvContents);
  assert.equal(first.csvContents.endsWith("\r\n"), true);
  assert.equal(first.csvContents.replaceAll("\r\n", "").includes("\n"), true, "quoted source newline remains data");

  const csv = parseCsv(first.csvContents);
  assert.deepEqual(csv[0], [...LOCAL_REPORT_CSV_COLUMNS]);
  assert.equal(csv.length, descriptions.length + 1);
  const descriptionIndex = LOCAL_REPORT_CSV_COLUMNS.indexOf("description");
  const syntheticIndex = LOCAL_REPORT_CSV_COLUMNS.indexOf("synthetic_data");
  assert.deepEqual(csv.slice(1, 5).map((row) => row[descriptionIndex]), descriptions.slice(0, 4));
  assert.deepEqual(csv.slice(5).map((row) => row[descriptionIndex]), descriptions.slice(4).map((value) => `'${value}`));
  assert.ok(csv.slice(1).every((row) => row.length === LOCAL_REPORT_CSV_COLUMNS.length && row[syntheticIndex] === "true"));
  assert.equal(first.manifest.synthetic_data, true);
  assert.equal(first.manifest.csv.encoding, "UTF-8");
  assert.equal(first.manifest.csv.line_endings, "CRLF");
  assert.equal(first.manifest.csv.rows, String(descriptions.length));
  assert.match(first.manifest.csv.sha256, /^sha256:[0-9a-f]{64}$/u);
  assert.match(first.manifest.manifest_digest, /^sha256:[0-9a-f]{64}$/u);
  assert.match(first.csvFilename, /datos-ficticios-demostracion/u);
  assert.equal(first.csvContents.includes("secret"), false);

  const redacted = await createLocalReportCsvExport(result, { includeAssignmentFields: false, includeConfirmerFields: false });
  const redactedCsv = parseCsv(redacted.csvContents);
  const assignmentIndex = LOCAL_REPORT_CSV_COLUMNS.indexOf("agent_assignment_id");
  const agentNameIndex = LOCAL_REPORT_CSV_COLUMNS.indexOf("agent_name");
  const confirmerIndex = LOCAL_REPORT_CSV_COLUMNS.indexOf("confirmer_id");
  assert.ok(redactedCsv.slice(1).every((row) => row[assignmentIndex] === "" && row[agentNameIndex] === "" && row[confirmerIndex] === ""));
});

test("empty and incomplete sources are distinguishable: valid emptiness has no range while incomplete acceptance fails", async () => {
  const empty = await report([]);
  assert.equal(empty.eventRange, null);
  assert.equal(empty.rows.length, 0);
  assert.deepEqual(empty.totals, { incomeClp: "0", outflowClp: "0", netClp: "0", creditClp: "0" });

  const incomplete: BrowserActivity = {
    id: uuid(70_001), spaceId: SPACE, agentAssignmentId: AGENT, kind: "sale", description: "Incompleto",
    amount: "100", amountClp: 100, person: "", paymentMethod: "efectivo",
    createdAt: "2026-06-01T00:00:00.000Z", receipt: uuid(70_002), syncStatus: "confirmed",
  };
  assert.throws(() => reportSourceFromBrowserState({
    state: { activities: [incomplete] }, outbox: [], spaceId: SPACE, profileId: PROFILE, authorizedAgents: agents, synthetic: false,
  }), /no conserva.*completos/u);
});

test("report protocol and fixed CSV order remain documented constants", () => {
  assert.equal(LOCAL_REPORT_VERSION, "rutbusiness.local-ledger-report.v1");
  assert.deepEqual([...LOCAL_REPORT_CSV_COLUMNS], [
    "report_version", "synthetic_data", "space_id", "sequence", "event_id", "receipt_id", "idempotency_key",
    "local_activity_id", "event_type", "movement", "amount_clp", "payment_method", "occurred_at", "accepted_at",
    "agent_assignment_id", "agent_name", "confirmer_id", "description", "person", "compensates_event_id",
  ]);
});
